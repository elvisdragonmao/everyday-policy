import { Counter, Gauge, Histogram, type Registry } from "prom-client";
import { revision, type LogEvent } from "./diagnostics.js";

export function operationalMetrics(registry: Registry) {
	const registers = [registry];
	const counter = (name: string, help: string, labelNames: string[] = []) => new Counter({ name, help, labelNames, registers });
	const tasks = counter("ep_task_runs_total", "Executed work, independent of HTTP readers", ["task", "outcome"]);
	const duration = new Histogram({
		name: "ep_task_duration_seconds",
		help: "Duration of executed work including failures",
		labelNames: ["task", "outcome"],
		buckets: [0.1, 0.5, 1, 2, 5, 10, 15, 30, 45, 60, 90, 120, 180, 300, 480, 600],
		registers
	});
	const runs = counter("ep_model_runs_total", "Model calls by provider, model and result", ["provider", "model", "outcome"]);
	const tokens = counter("ep_model_tokens_total", "Reported tokens including cached input", ["provider", "model", "direction"]);
	const cost = counter("ep_model_reported_usd_total", "Cost reported by provider, not an invoice", ["provider", "model"]);
	const tools = counter("ep_tool_calls_total", "Model tool invocations", ["tool"]);
	const draw = counter("ep_card_events_total", "Card drawing failures, retries and fallbacks", ["event"]);
	const dropped = counter("ep_log_write_failures_total", "Failures writing structured events");
	const health = new Gauge({ name: "ep_dependency_up", help: "Last successful dependency probe", labelNames: ["component"], registers });
	new Gauge({ name: "ep_build_info", help: "Deployed application revision", labelNames: ["revision"], registers }).set({ revision }, 1);
	new Gauge({
		name: "ep_process_resident_bytes",
		help: "API resident memory in bytes",
		registers,
		collect() {
			this.set(process.memoryUsage().rss);
		}
	});
	new Gauge({
		name: "ep_process_cpu_seconds_total",
		help: "API process CPU seconds",
		registers,
		collect() {
			const { system, user } = process.cpuUsage();
			this.set((system + user) / 1e6);
		}
	});
	for (const task of ["analysis", "digests", "pages"])
		for (const outcome of ["success", "error", "cancelled", "conflict"]) {
			tasks.inc({ task, outcome }, 0);
			duration.zero({ task, outcome });
		}
	for (const event of ["card_retry", "card_draw_failed", "card_rejected", "card_plain", "card_text_only", "cards_removed"]) draw.inc({ event }, 0);
	return {
		health,
		dropped,
		observe(row: LogEvent) {
			const { event, task, outcome, provider, model } = row;
			if (event === "task_finished" && task && outcome) {
				tasks.inc({ task, outcome });
				duration.observe({ task, outcome }, row.duration_ms! / 1000);
			}
			if (event === "model_finished" && provider && model && outcome) {
				runs.inc({ provider, model, outcome });
				if (row.input_tokens !== undefined) tokens.inc({ provider, model, direction: "input" }, row.input_tokens);
				if (row.output_tokens !== undefined) tokens.inc({ provider, model, direction: "output" }, row.output_tokens);
				if (row.cost_usd !== undefined) cost.inc({ provider, model }, row.cost_usd);
			}
			if (event === "tool_called" && row.tool) tools.inc({ tool: row.tool });
			if (event.startsWith("card_") || event === "cards_removed") draw.inc({ event }, event === "card_rejected" ? 1 : (row.count ?? 1));
		}
	};
}
