import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { ApiModels } from "../../validation.js";
import { claudeToken } from "./claude-login.js";
import { writeTrace } from "./prompts.js";
import { codexOutputSchema, decodeCodexOutput } from "./structured-output.js";

export const providerSchema = z.enum(["codex", "claude"]);
export type NativeProvider = z.infer<typeof providerSchema>;
/** A model name or alias for the native CLI, e.g. "sonnet" for claude or "gpt-5.5" for codex. */
export const effortSchema = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
export const modelSchema = z.string().regex(/^[\w.:-]{1,64}$/);

export class NativeRunError extends Error {
	constructor(
		readonly reason: "not_signed_in" | "timeout" | "rate_limit" | "policy_tools_not_authorized" | "schema_rejected",
		readonly provider: NativeProvider,
		readonly limit?: { resetsAt?: number; rateLimitType?: string }
	) {
		super(reason === "not_signed_in" ? `${provider} is not signed in` : `${provider}: ${reason}`);
	}
}

// These named tools only query the public policy dataset. Keep new MCP tools out until reviewed.
const automaticPolicyTools = ["search_policies", "get_policy_evidence", "search_documents", "search_laws", "search_statistics"] as const;
// check_card renders a card layout in a local headless browser and reports what does not fit (pages/card-tools.ts).
const cardTools = ["check_card"] as const;

function codexPolicyTools(server: { command: string; args: string[] }, toolset?: Toolset) {
	const allowed = toolset === "cards" ? cardTools : automaticPolicyTools;
	return [
		"-c",
		`mcp_servers.policy.command=${JSON.stringify(server.command)}`,
		"-c",
		`mcp_servers.policy.args=${JSON.stringify(server.args)}`,
		"-c",
		`mcp_servers.policy.enabled_tools=${JSON.stringify(allowed)}`,
		...allowed.flatMap(tool => ["-c", `mcp_servers.policy.tools.${tool}.approval_mode="approve"`])
	];
}

/** What the model is doing, for progress reports: a policy-tool call, or writing its final answer. */
export type NativeEvent = { kind: "tool"; name: string } | { kind: "writing" };

export type Toolset = "cards";

export type RunOptions = {
	image?: ApiModels["AnalysisImage"];
	model?: string;
	effort?: ApiModels["ThinkingEffort"];
	/** JSON Schema of the answer; the CLI enforces it. */
	schema?: Record<string, unknown>;
	/** Give the model the read-only policy database tools (see mcp-server.ts), or with `cards` only check_card, which draws answer cards. */
	tools?: boolean | Toolset;
	/** A directory the tools may write to, kept after the run: check_card saves each layout it checked there. */
	toolDir?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	onEvent?: (event: NativeEvent) => void;
	/** Name of the step for AI_TRACE_DIR (see prompts.ts): the prompt and answer are written there. */
	trace?: string;
};

/** Settings the policy-tools MCP server needs, written to an owner-only file instead of the command line. */
function toolEnvironment(toolset: Toolset | undefined, toolDir: string | undefined) {
	const lines = ["PGHOST", "PGPORT", "POSTGRES_PASSWORD", "EMBED_URL", "CHROMIUM_PATH"].flatMap(name => (process.env[name] ? [`${name}=${JSON.stringify(process.env[name])}`] : []));
	if (toolset) lines.push(`POLICY_TOOLSET=${toolset}`);
	if (toolDir) lines.push(`POLICY_TOOL_DIR=${JSON.stringify(toolDir)}`);
	return lines.join("\n") + "\n";
}

/** How to start the policy-tools MCP server: the compiled file, or the TypeScript source under tsx in development. */
function toolServer(envFile: string) {
	const source = import.meta.url.endsWith(".ts");
	const server = fileURLToPath(new URL(source ? "../../mcp-server.ts" : "../../mcp-server.js", import.meta.url));
	const args = [`--env-file=${envFile}`, ...(source ? ["--import", import.meta.resolve("tsx")] : []), server];
	return { command: process.execPath, args };
}

export async function signedIn(provider: NativeProvider, cwd: string, env: NodeJS.ProcessEnv) {
	if (provider === "claude" && env.CLAUDE_CODE_OAUTH_TOKEN) return true;
	const [command, args] = provider === "codex" ? ["codex", ["-c", 'cli_auth_credentials_store="file"', "login", "status"]] : ["claude", ["auth", "status", "--json"]];
	const { code, stdout, stderr } = await collect(command, args, { cwd, env, timeoutMs: 8000 });
	if (provider === "codex") return /Logged in using ChatGPT/i.test(stdout + stderr);
	if (code !== 0) return false;
	try {
		const status = JSON.parse(stdout) as { loggedIn?: boolean; authMethod?: string; apiProvider?: string };
		return status.loggedIn === true && status.authMethod === "claude.ai" && status.apiProvider === "firstParty";
	} catch {
		return false;
	}
}

function collect(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }) {
	return new Promise<{ code: number | null; stdout: string; stderr: string }>(resolve => {
		const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs);
		child.stdout.on("data", chunk => (stdout += chunk));
		child.stderr.on("data", chunk => (stderr += chunk));
		child.once("error", () => resolve({ code: -1, stdout, stderr }));
		child.once("close", code => {
			clearTimeout(timer);
			resolve({ code, stdout, stderr });
		});
	});
}

/**
 * Run one prompt through the signed-in native CLI (Claude Code or Codex) and return its JSON answer.
 * Built-in tools, web access, user settings and other MCP servers are off; with `tools` the model gets
 * only the read-only policy database tools.
 */
export async function runNative(provider: NativeProvider, prompt: string, options: RunOptions = {}): Promise<unknown> {
	const { trace, onEvent, ...rest } = options;
	if (!trace || !process.env.AI_TRACE_DIR) return runOnce(provider, prompt, options);
	const started = Date.now();
	const toolCalls: string[] = [];
	const record = { provider, model: options.model ?? "default", tools: toolCalls, prompt };
	try {
		const answer = await runOnce(provider, prompt, {
			...rest,
			onEvent: event => {
				if (event.kind === "tool") toolCalls.push(event.name);
				onEvent?.(event);
			}
		});
		await writeTrace(trace, { ...record, ms: Date.now() - started, answer });
		return answer;
	} catch (error) {
		await writeTrace(trace, { ...record, ms: Date.now() - started, error: String(error) });
		throw error;
	}
}

export async function nativeEnvironment(provider: NativeProvider): Promise<NodeJS.ProcessEnv> {
	const token = provider === "claude" ? await claudeToken() : undefined;
	return {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		USER: process.env.USER,
		USERPROFILE: process.env.USERPROFILE,
		CODEX_HOME: process.env.CODEX_HOME,
		CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
		...(token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {}),
		LANG: "C.UTF-8"
	};
}

async function runOnce(provider: NativeProvider, prompt: string, options: RunOptions): Promise<unknown> {
	const { model, effort, schema, tools = false, timeoutMs = 120_000, signal, onEvent, image } = options;
	if (model !== undefined) modelSchema.parse(model);
	if (effort !== undefined) effortSchema.parse(effort);
	const toolset = typeof tools === "string" ? tools : undefined;
	const cwd = await mkdtemp(join(tmpdir(), "everyday-policy-model-"));
	const env = await nativeEnvironment(provider);
	try {
		if (!(await signedIn(provider, cwd, env))) {
			throw new NativeRunError("not_signed_in", provider);
		}
		const schemaFile = join(cwd, "schema.json");
		const lastMessage = join(cwd, "last-message.txt");
		const envFile = join(cwd, "tools.env");
		let imagePath: string | undefined;
		if (provider === "codex" && image) {
			const extension = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" }[image.contentType];
			imagePath = join(cwd, "attachment." + extension);
			await writeFile(imagePath, Buffer.from(image.base64, "base64"), { mode: 0o600 });
		}
		if (provider === "codex" && schema) await writeFile(schemaFile, JSON.stringify(codexOutputSchema(schema)));
		if (tools) {
			await writeFile(envFile, toolEnvironment(toolset, options.toolDir), { mode: 0o600 });
			await chmod(envFile, 0o600);
		}
		const server = tools ? toolServer(envFile) : undefined;

		const args =
			provider === "codex"
				? [
						...(model ? ["-c", `model="${model}"`] : []),
						...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : []),
						"-a",
						"never",
						"-c",
						'web_search="disabled"',
						"-c",
						'cli_auth_credentials_store="file"',
						...(server ? codexPolicyTools(server, toolset) : []),
						"--disable",
						"shell_tool",
						"--disable",
						"unified_exec",
						"--disable",
						"computer_use",
						"--disable",
						"plugins",
						"exec",
						"--json",
						"-o",
						lastMessage,
						...(schema ? ["--output-schema", schemaFile] : []),
						"--ignore-user-config",
						"--ephemeral",
						"--skip-git-repo-check",
						"--sandbox",
						"read-only",
						...(imagePath ? ["--image=" + imagePath, "--"] : []),
						"-"
					]
				: [
						...(model ? ["--model", model] : []),
						...(effort ? ["--effort", effort] : []),
						"--print",
						...(image ? ["--input-format", "stream-json"] : []),
						"--output-format",
						"stream-json",
						"--verbose",
						...(schema ? ["--json-schema", JSON.stringify(schema)] : []),
						"--tools",
						"",
						"--strict-mcp-config",
						"--mcp-config",
						JSON.stringify({ mcpServers: server ? { policy: server } : {} }),
						...(server ? ["--allowedTools", "mcp__policy"] : []),
						"--setting-sources",
						"",
						"--disable-slash-commands",
						"--no-session-persistence"
					];

		const child = spawn(provider, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
		const stop = () => child.kill("SIGTERM");
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			stop();
		}, timeoutMs);
		signal?.addEventListener("abort", stop, { once: true });
		const input =
			provider === "claude" && image
				? JSON.stringify({
						type: "user",
						message: {
							role: "user",
							content: [
								{ type: "text", text: prompt },
								{ type: "image", source: { type: "base64", media_type: image.contentType, data: image.base64 } }
							]
						},
						parent_tool_use_id: null
					}) + "\n"
				: prompt;
		child.stdin.on("error", () => {}).end(input);
		let stderr = "";
		child.stderr.on("data", chunk => (stderr = (stderr + chunk).slice(-4000)));

		let answer: unknown;
		let text: string | undefined;
		let providerError: NativeRunError | undefined;
		let rateLimit: NativeRunError["limit"];
		let codexPolicyApprovalRequired = false;
		let codexPolicyLookupCompleted = false;
		const lines = createInterface({ input: child.stdout });
		lines.on("line", line => {
			let event: Record<string, unknown>;
			try {
				event = JSON.parse(line) as Record<string, unknown>;
			} catch {
				return;
			}
			if (provider === "claude") readClaudeEvent(event);
			else readCodexEvent(event);
		});

		function readClaudeEvent(event: Record<string, unknown>) {
			if (event.type === "rate_limit_event") {
				const info = event.rate_limit_info as { status?: string; resetsAt?: number; rateLimitType?: string } | undefined;
				if (info?.status === "rejected") rateLimit = { resetsAt: info.resetsAt, rateLimitType: info.rateLimitType };
			}
			if (event.type === "assistant") {
				if (event.error === "rate_limit") providerError = new NativeRunError("rate_limit", provider, rateLimit);
				if (event.error === "authentication_failed") providerError = new NativeRunError("not_signed_in", provider);
				const content = (event.message as { content?: { type: string; name?: string }[] } | undefined)?.content ?? [];
				for (const part of content) {
					if (part.type !== "tool_use" || !part.name) continue;
					if (part.name === "StructuredOutput") onEvent?.({ kind: "writing" });
					else onEvent?.({ kind: "tool", name: part.name.replace(/^mcp__policy__/, "") });
				}
			} else if (event.type === "result") {
				const usage = (event.usage ?? {}) as Record<string, number | undefined>;
				const input = (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
				console.error(
					JSON.stringify({
						native: "claude",
						model: model ?? "default",
						inputTokens: input,
						outputTokens: usage.output_tokens,
						costUsd: event.total_cost_usd,
						ms: event.duration_ms,
						turns: event.num_turns
					})
				);
				if (event.is_error === false) {
					answer = event.structured_output;
					text = typeof event.result === "string" ? event.result : undefined;
				}
			}
		}

		function readCodexEvent(event: Record<string, unknown>) {
			if (event.type === "turn.failed") {
				const failure = event.error as { message?: string } | undefined;
				if (failure?.message?.includes("invalid_json_schema")) providerError = new NativeRunError("schema_rejected", provider);
			}
			const item = event.item as { type?: string; tool?: string; text?: string; server?: string; status?: string; error?: string | { message?: string } } | undefined;
			if (event.type === "item.started" && item?.type === "mcp_tool_call" && item.tool) onEvent?.({ kind: "tool", name: item.tool });
			if (event.type === "item.completed" && item?.type === "mcp_tool_call" && item.server === "policy") {
				if (item.status === "completed") codexPolicyLookupCompleted = true;
				const message = typeof item.error === "string" ? item.error : item.error?.message;
				if (message && /approval.*unavailable|approval required/i.test(message)) codexPolicyApprovalRequired = true;
			}
			if (event.type === "item.completed" && item?.type === "agent_message") {
				onEvent?.({ kind: "writing" });
				text = item.text;
			}
		}

		const exit = await new Promise<number | null>(resolve => {
			child.once("error", () => resolve(-1));
			child.once("close", resolve);
		});
		clearTimeout(timer);
		signal?.removeEventListener("abort", stop);
		if (signal?.aborted) throw new Error("Cancelled");
		if (providerError) throw providerError;
		if (codexPolicyApprovalRequired && !codexPolicyLookupCompleted) throw new NativeRunError("policy_tools_not_authorized", provider);
		if (timedOut) throw new NativeRunError("timeout", provider);
		if (provider === "codex") text = (await readFile(lastMessage, "utf8").catch(() => undefined)) ?? text;
		if (answer === undefined && text) {
			try {
				answer = JSON.parse(text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1"));
			} catch {
				// Reported below.
			}
		}
		if (answer === undefined) {
			console.error(JSON.stringify({ native: provider, exit, stderr: stderr.slice(-1000) }));
			throw new Error(`${provider} did not return valid JSON${exit === null ? " in time" : ""}`);
		}
		return provider === "codex" && schema ? decodeCodexOutput(answer, schema) : answer;
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}
