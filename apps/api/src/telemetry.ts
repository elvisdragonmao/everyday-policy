import type { FastifyInstance, FastifyReply } from "fastify";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { Counter, Histogram, Registry } from "prom-client";
import type { readConfig } from "./config.js";
import { context, diagnose, eventWriter, type Context, type LogEvent } from "./diagnostics.js";
import { operationalMetrics } from "./operational-metrics.js";

type Failure = { code: string; stage?: string } & Partial<ReturnType<typeof diagnose>>;
const failures = new WeakMap<FastifyReply, Failure>();
const outcomes = ["success", "error", "cancelled"] as const;
const investigationKinds = ["server", "stream"] as const;
const tracked = (route: string) => /^\/api\/(?!health(?:\/|$)|admin(?:\/|$)|crawler(?:\/|$))[^*]+$/.test(route);
export const requestId = () => "ep-" + randomBytes(12).toString("hex");

export function markFailure(reply: FastifyReply, code: string, stage?: string, error?: unknown) {
	failures.set(reply, { code, stage, ...(error === undefined ? {} : diagnose(error)) });
	return reply.request.id;
}

export async function registerTelemetry(app: FastifyInstance, config: ReturnType<typeof readConfig>) {
	const registry = new Registry();
	const count = new Counter({
		name: "ep_http_requests_total",
		help: "Public API requests by method, route and application outcome",
		labelNames: ["method", "route", "outcome"],
		registers: [registry]
	});
	const responses = new Counter({
		name: "ep_http_responses_total",
		help: "Completed public API responses by exact HTTP status",
		labelNames: ["status"],
		registers: [registry]
	});
	// Establish a zero baseline even for codes that have yet to occur.
	for (let status = 100; status <= 599; status++) responses.inc({ status: String(status) }, 0);

	const investigations = new Counter({
		name: "ep_http_investigations_total",
		help: "Server responses and failed streams that require investigation",
		labelNames: ["method", "route", "kind"],
		registers: [registry]
	});
	const duration = new Histogram({
		name: "ep_http_request_duration_seconds",
		help: "Public API response duration including streamed generation",
		labelNames: ["method", "route", "outcome"],
		buckets: [0.025, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120, 300],
		registers: [registry]
	});
	const metrics = operationalMetrics(registry);
	const spool = config.OBSERVABILITY_LOG_DIR
		? eventWriter(config.OBSERVABILITY_LOG_DIR, () => {
				metrics.dropped.inc();
				app.log.warn("Structured event write failed");
			})
		: undefined;
	const write = (row: LogEvent) => {
		metrics.observe(row);
		spool?.write(row);
		if (row.level === "error") app.log.error(row, "Operation failed");
	};
	app.addHook("onClose", async () => {
		await spool?.flush();
	});
	app.addHook("onReady", async () => write({ level: "info", event: "service_started" }));

	app.addHook("onRoute", route => {
		if (!tracked(route.url)) return;
		for (const method of [route.method].flat()) {
			for (const outcome of outcomes) count.inc({ method, route: route.url, outcome }, 0);
			for (const kind of investigationKinds) investigations.inc({ method, route: route.url, kind }, 0);
		}
	});
	app.addHook("onRequest", (request, reply, done) => {
		reply.header("x-request-id", request.id);
		const route = request.routeOptions.url ?? "";
		if (!tracked(route)) return done();
		const ids: Context = { write, route, method: request.method, request_id: request.id };
		const core = request.method === "POST" && ["/api/analysis", "/api/digests", "/api/pages"].includes(route);
		if (core) write({ route, method: request.method, request_id: request.id, event: "http_started", level: "info" });
		const start = performance.now();
		let recorded = false;
		function finish(finished: boolean) {
			if (recorded) return;
			recorded = true;
			const status = reply.raw.statusCode;
			const failure = failures.get(reply);
			const outcome = finished ? (status >= 400 || failure ? "error" : "success") : "cancelled";
			const durationMs = Math.round(performance.now() - start);
			const labels = { method: request.method, route, outcome };
			if (finished) {
				responses.inc({ status: String(status) });
				if (status >= 500) investigations.inc({ method: request.method, route, kind: "server" });
				else if (status < 400 && failure) investigations.inc({ method: request.method, route, kind: "stream" });
			}
			count.inc(labels);
			duration.observe(labels, durationMs / 1000);
			if (!core && outcome !== "error") return;
			const level = outcome !== "error" || status === 401 ? "info" : status >= 400 && status < 500 ? "warn" : "error";
			write({
				route,
				method: request.method,
				request_id: request.id,
				job_id: ids.job_id,
				task: ids.task,
				event: "http_finished",
				level,
				status,
				outcome,
				duration_ms: durationMs,
				...(outcome === "error" ? { error_id: request.id, ...(failure ?? { code: "http_" + status }) } : {})
			});
		}
		reply.raw.once("finish", () => finish(true));
		reply.raw.once("close", () => finish(reply.raw.writableFinished));
		context.run(ids, done);
	});
	app.addHook("onSend", async (request, reply, body) => {
		if (reply.statusCode >= 400) reply.header("x-error-id", request.id);
		return body;
	});

	if (!config.OBSERVABILITY_METRICS_PORT) return { metrics, write };
	const port = config.OBSERVABILITY_METRICS_PORT;
	const server = createServer(async (request, response) => {
		if (request.method !== "GET" || request.url !== "/metrics") {
			response.writeHead(404).end();
			return;
		}
		response.writeHead(200, { "content-type": registry.contentType }).end(await registry.metrics());
	});
	app.addHook("onReady", async () => {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(port, "0.0.0.0", () => {
				server.off("error", reject);
				resolve();
			});
		});
	});
	app.addHook("onClose", async () => {
		await new Promise<void>(resolve => server.close(() => resolve()));
	});
	return { metrics, write };
}
