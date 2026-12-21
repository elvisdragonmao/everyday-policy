import { z } from "zod";
import type { ApiModels } from "../../validation.js";
import { readApiKey } from "./api-keys.js";
import { apiDefaults, effortSchema, modelSchema, NativeRunError, type ApiProvider } from "./providers.js";

const endpoints = {
	openai: "https://api.openai.com/v1",
	anthropic: "https://api.anthropic.com/v1"
};

/** Keep credentials on their own origin. Provider errors may echo the key or the user's input. */
export async function apiRequest(provider: ApiProvider, signal: AbortSignal, body?: object, candidateKey?: string): Promise<unknown> {
	const key = candidateKey ?? (await readApiKey(provider));
	if (!key) throw new NativeRunError("api_key", provider);
	const openai = provider === "openai";
	const path = body ? (openai ? "/responses" : "/messages") : openai ? "/models" : "/models?limit=100";
	try {
		const response = await fetch(endpoints[provider] + path, {
			method: body ? "POST" : "GET",
			headers: {
				"content-type": "application/json",
				...(openai ? { authorization: "Bearer " + key } : { "x-api-key": key, "anthropic-version": "2023-06-01" })
			},
			body: body ? JSON.stringify(body) : undefined,
			redirect: "error",
			signal
		});
		if (response.ok) return await response.json();
		const detail = await response.text();
		if (response.status === 401 || response.status === 403) throw new NativeRunError("api_key", provider);
		if (response.status === 429 || response.status === 402 || /credit balance is too low|insufficient_quota/i.test(detail)) throw new NativeRunError("rate_limit", provider);
		if (response.status === 400 && /schema|output_config\.format/i.test(detail)) throw new NativeRunError("schema_rejected", provider);
	} catch (error) {
		signal.throwIfAborted();
		if (error instanceof NativeRunError) throw error;
	}
	throw new NativeRunError("api_unavailable", provider);
}

const capability = z.object({ supported: z.boolean() });
const catalog = z.object({
	data: z.array(
		z.object({
			id: z.string(),
			display_name: z.string().optional(),
			capabilities: z
				.object({
					image_input: capability.optional(),
					structured_outputs: capability.optional(),
					effort: z.object({ supported: z.boolean() }).catchall(capability).optional()
				})
				.optional()
		})
	)
});

type Effort = ApiModels["ThinkingEffort"];

/** OpenAI's list includes embeddings, audio, image generation and other incompatible endpoints. */
function openAiEfforts(id: string): Effort[] | undefined {
	const model = id.replace(/-\d{4}-\d{2}-\d{2}$/, "");
	if (/^gpt-4(?:o|\.1)(?:-mini|-nano)?$/.test(model)) return [];
	if (/^gpt-5(?:-mini|-nano)?$/.test(model)) return ["minimal", "low", "medium", "high"];
	if (/^gpt-5\.\d+(?:-mini|-nano)?$/.test(model)) return model === "gpt-5.1" ? ["none", "low", "medium", "high"] : ["none", "low", "medium", "high", "xhigh"];
	if (/^gpt-6(?:\.\d+)?(?:-astra|-luna|-mini|-nano)?$/.test(model)) return ["low", "medium", "high", "xhigh"];
	return undefined;
}

export async function apiModels(provider: ApiProvider, candidateKey?: string): Promise<ApiModels["AiModelOption"][]> {
	const { data } = catalog.parse(await apiRequest(provider, AbortSignal.timeout(12_000), undefined, candidateKey));
	const models: ApiModels["AiModelOption"][] = [];
	for (const { id, display_name, capabilities } of data) {
		if (!modelSchema.safeParse(id).success) continue;
		let efforts: Effort[];
		if (provider === "openai") {
			const supported = openAiEfforts(id);
			if (!supported) continue;
			efforts = supported;
		} else {
			if (!id.startsWith("claude-") || capabilities?.structured_outputs?.supported === false || capabilities?.image_input?.supported === false) continue;
			const effort = capabilities?.effort;
			efforts = effort?.supported ? effortSchema.options.filter(value => effort[value]?.supported) : [];
		}
		models.push({ id, name: display_name || id, isDefault: id === apiDefaults[provider], efforts });
	}
	if (!models.length) throw new Error("No compatible models");
	return models;
}
