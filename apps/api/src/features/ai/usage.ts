import { record, type Detail } from "../../diagnostics.js";
import { automaticPolicyTools, cardTools, modelSchema, selectedModel, type NativeProvider, type RunOptions } from "./providers.js";

const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
const approvedTools = new Set<string>([...automaticPolicyTools, ...cardTools]);
export const trackedTool = (tool: string) => (approvedTools.has(tool) ? tool : "other");

/** Each API tool round can have its own usage. Missing amounts are unknown, not zero. */
export async function observeModel<T>(provider: NativeProvider, options: RunOptions, run: (options: RunOptions) => Promise<T>): Promise<T> {
	const start = performance.now();
	const stage = options.trace;
	const data: Detail = { provider, model: modelSchema.safeParse(selectedModel(provider, options.model)).data ?? "default", stage };
	record("model_started", "info", data);
	let failure: unknown;
	try {
		return await run({
			...options,
			onUsage: (usage, cost, model) => {
				if (modelSchema.safeParse(model).success) data.model = String(model);
				if (usage && typeof usage === "object") {
					const u = usage as Record<string, unknown>;
					const inputs = [u.input_tokens, u.cache_creation_input_tokens, u.cache_read_input_tokens].map(number);
					if (inputs.some(v => v !== undefined)) data.input_tokens = (data.input_tokens ?? 0) + inputs.reduce<number>((sum, n) => sum + (n ?? 0), 0);
					const output = number(u.output_tokens);
					if (output !== undefined) data.output_tokens = (data.output_tokens ?? 0) + output;
				}
				const usd = number(cost);
				if (usd !== undefined) data.cost_usd = (data.cost_usd ?? 0) + usd;
				options.onUsage?.(usage, cost, model);
			},
			onEvent: event => {
				if (event.kind === "tool") record("tool_called", "info", { provider, stage, tool: trackedTool(event.name) });
				options.onEvent?.(event);
			}
		});
	} catch (error) {
		failure = error;
		throw error;
	} finally {
		const outcome = options.signal?.aborted ? "cancelled" : failure ? "error" : "success";
		record("model_finished", outcome === "error" ? "warn" : "info", { ...data, outcome, duration_ms: Math.round(performance.now() - start) }, failure);
	}
}
