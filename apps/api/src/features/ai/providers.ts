import type { Pool } from "pg";
import { z } from "zod";
import type { ApiModels } from "../../validation.js";

export const providerSchema = z.enum(["codex", "claude", "openai", "anthropic"]);
export type NativeProvider = z.infer<typeof providerSchema>;
export type CliProvider = ApiModels["CliProvider"];
export type ApiProvider = Exclude<NativeProvider, CliProvider>;
export function isApiProvider(provider: NativeProvider): provider is ApiProvider {
	return provider === "openai" || provider === "anthropic";
}

export const apiDefaults: Record<ApiProvider, string> = { openai: "gpt-5.4-mini", anthropic: "claude-haiku-5-5" };
/** Resolve a blank API selection before recording which model generated a page. */
export function selectedModel(provider: NativeProvider, model?: string) {
	return model ?? (isApiProvider(provider) ? apiDefaults[provider] : undefined);
}

export const effortSchema = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
export const modelSchema = z.string().regex(/^[\w.:-]{1,64}$/);

export class NativeRunError extends Error {
	constructor(
		readonly reason: "not_signed_in" | "timeout" | "rate_limit" | "policy_tools_not_authorized" | "schema_rejected" | "api_key" | "api_unavailable",
		readonly provider: NativeProvider,
		readonly limit?: { resetsAt?: number; rateLimitType?: string }
	) {
		super(reason === "not_signed_in" ? `${provider} is not signed in` : reason === "api_key" ? `Check the ${provider} API key in /admin` : `${provider}: ${reason}`);
	}
}

/** What the model is doing, for progress reports: a policy-tool call, or writing its final answer. */
export type NativeEvent = { kind: "tool"; name: string } | { kind: "writing" };

export type Toolset = "cards";

export type RunOptions = {
	image?: ApiModels["AnalysisImage"];
	model?: string;
	effort?: ApiModels["ThinkingEffort"];
	/** JSON Schema of the answer, validated by the caller. */
	schema?: Record<string, unknown>;
	/** Give the model the read-only policy database tools (see mcp-server.ts), or with `cards` icon search and card checking. */
	tools?: Pool | Toolset;
	/** A directory the tools may write to, kept after the run: check_card saves each layout it checked there. */
	toolDir?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	onEvent?: (event: NativeEvent) => void;
	onUsage?: (usage: unknown, cost?: unknown, model?: unknown) => void;
	/** Name of the step for AI_TRACE_DIR (see prompts.ts): the prompt and answer are written there. */
	trace?: string;
};

// These named tools only query the public policy dataset. Keep new MCP tools out until reviewed.
export const automaticPolicyTools = ["search_policies", "get_policy_evidence", "search_documents", "search_laws", "search_statistics"] as const;
// check_card renders a card layout in a local headless browser and reports what does not fit (pages/card-tools.ts).
export const cardTools = ["check_card", "search_icons"] as const;
