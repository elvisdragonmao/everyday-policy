import { z } from "zod";
import { record } from "../../diagnostics.js";
import { apiRequest } from "./api-client.js";
import { apiDefaults, automaticPolicyTools, cardTools, NativeRunError, type ApiProvider, type RunOptions } from "./providers.js";
import { anthropicOutputSchema, codexOutputSchema, decodeCodexOutput } from "./structured-output.js";
import { trackedTool } from "./usage.js";

type Tool = {
	name: string;
	description: string;
	inputSchema: object;
	run: (input: Record<string, unknown>) => Promise<unknown>;
};

/** Bind the same tools as the CLI's MCP server to this run's database or card directory. */
async function toolsFor({ tools, toolDir }: RunOptions): Promise<Tool[]> {
	if (!tools) return [];
	if (tools === "cards") {
		const { cardToolDefinitions } = await import("../pages/card-tools.js");
		return cardToolDefinitions(toolDir)
			.filter(tool => cardTools.includes(tool.name))
			.map(tool => ({ ...tool, run: input => tool.run(undefined, input) }));
	}
	const { toolDefinitions } = await import("../pages/tools.js");
	return toolDefinitions.filter(tool => automaticPolicyTools.includes(tool.name)).map(tool => ({ ...tool, run: input => tool.run(tools, input) }));
}

const inputObject = z.record(z.string(), z.unknown());
async function callTool(provider: ApiProvider, tools: Tool[], name: string, args: unknown, options: RunOptions) {
	const tool = tools.find(tool => tool.name === name);
	if (!tool) throw new NativeRunError("policy_tools_not_authorized", provider);
	options.onEvent?.({ kind: "tool", name });
	try {
		const input = inputObject.parse(typeof args === "string" ? JSON.parse(args) : args);
		const text = JSON.stringify(await tool.run(input));
		return { text: text.length > 30_000 ? text.slice(0, 30_000) + "…(truncated: ask for fewer results)" : text, failed: false };
	} catch (error) {
		record("tool_failed", "warn", { provider, stage: options.trace, tool: trackedTool(name) }, error);
		// Never forward database exceptions, paths or browser errors to the provider.
		return { text: "Tool failed. Check the arguments and try a different query.", failed: true };
	}
}

function reportUsage(raw: unknown, options: RunOptions) {
	if (raw && typeof raw === "object" && "usage" in raw) options.onUsage?.(raw.usage, undefined, "model" in raw ? raw.model : undefined);
}

const maxTurns = 16;
const openAiResponse = z.object({
	status: z.literal("completed"),
	output: z.array(z.looseObject({ type: z.string() }))
});
const functionCall = z.object({ name: z.string(), call_id: z.string(), arguments: z.string() });
const message = z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })) });

async function openAi(prompt: string, options: RunOptions, tools: Tool[], signal: AbortSignal) {
	const { image, effort, schema, model = apiDefaults.openai } = options;
	const content: object[] = [{ type: "input_text", text: prompt }];
	if (image) content.push({ type: "input_image", image_url: `data:${image.contentType};base64,${image.base64}` });
	const input: object[] = [{ role: "user", content }];
	const body = {
		model,
		input,
		store: false,
		...(effort && !model.startsWith("gpt-4") ? { reasoning: { effort } } : {}),
		text: { format: schema ? { type: "json_schema", name: "answer", strict: true, schema: codexOutputSchema(schema) } : { type: "json_object" } },
		tools: tools.map(({ name, description, inputSchema }) => ({ type: "function", name, description, parameters: inputSchema, strict: false }))
	};
	for (let turn = 0; turn < maxTurns; turn++) {
		signal.throwIfAborted();
		const raw = await apiRequest("openai", signal, body);
		reportUsage(raw, options);
		const { output } = openAiResponse.parse(raw);
		const calls = output.filter(item => item.type === "function_call");
		if (!calls.length) {
			return output
				.filter(item => item.type === "message")
				.flatMap(item => message.parse(item).content)
				.filter(part => part.type === "output_text")
				.map(part => part.text)
				.join("");
		}
		// Replay the whole output, including any reasoning items, without server-side storage.
		input.push(...output);
		for (const call of calls) {
			signal.throwIfAborted();
			const { name, call_id, arguments: args } = functionCall.parse(call);
			const result = await callTool("openai", tools, name, args, options);
			input.push({ type: "function_call_output", call_id, output: result.text });
		}
	}
	throw new NativeRunError("api_unavailable", "openai");
}

const anthropicResponse = z.object({
	stop_reason: z.enum(["end_turn", "tool_use"]),
	content: z.array(z.looseObject({ type: z.string(), text: z.string().optional() }))
});
const toolUse = z.object({ id: z.string(), name: z.string(), input: inputObject });

async function anthropic(prompt: string, options: RunOptions, tools: Tool[], signal: AbortSignal) {
	const { image, effort, schema, model = apiDefaults.anthropic } = options;
	const content: object[] = [{ type: "text", text: prompt }];
	if (image) content.push({ type: "image", source: { type: "base64", media_type: image.contentType, data: image.base64 } });
	const messages: object[] = [{ role: "user", content }];
	const body = {
		model,
		messages,
		max_tokens: 16384,
		output_config: {
			...(effort && !model.startsWith("claude-haiku-4-5") ? { effort } : {}),
			...(schema ? { format: { type: "json_schema", schema: anthropicOutputSchema(schema) } } : {})
		},
		tools: tools.map(({ name, description, inputSchema }) => ({ name, description, input_schema: inputSchema }))
	};
	for (let turn = 0; turn < maxTurns; turn++) {
		signal.throwIfAborted();
		const raw = await apiRequest("anthropic", signal, body);
		reportUsage(raw, options);
		const response = anthropicResponse.parse(raw);
		if (response.stop_reason === "end_turn")
			return response.content
				.filter(part => part.type === "text")
				.map(part => part.text)
				.join("");
		const results = [];
		for (const part of response.content) {
			if (part.type !== "tool_use") continue;
			signal.throwIfAborted();
			const { id, name, input } = toolUse.parse(part);
			const result = await callTool("anthropic", tools, name, input, options);
			results.push({ type: "tool_result", tool_use_id: id, content: result.text, is_error: result.failed });
		}
		if (!results.length) break;
		messages.push({ role: "assistant", content: response.content }, { role: "user", content: results });
	}
	throw new NativeRunError("api_unavailable", "anthropic");
}

export async function runApi(provider: ApiProvider, prompt: string, options: RunOptions): Promise<unknown> {
	const deadline = AbortSignal.timeout(options.timeoutMs ?? 120_000);
	const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
	try {
		signal.throwIfAborted();
		const tools = await toolsFor(options);
		const text = await (provider === "openai" ? openAi : anthropic)(prompt, options, tools, signal);
		signal.throwIfAborted();
		options.onEvent?.({ kind: "writing" });
		const value: unknown = JSON.parse(text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1"));
		return provider === "openai" && options.schema ? decodeCodexOutput(value, options.schema) : value;
	} catch (error) {
		if (options.signal?.aborted) throw new Error("Cancelled");
		if (deadline.aborted) throw new NativeRunError("timeout", provider);
		if (error instanceof NativeRunError) throw error;
		throw new NativeRunError("api_unavailable", provider);
	}
}
