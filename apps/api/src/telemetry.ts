import type { FastifyInstance, FastifyReply } from "fastify";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { Counter, Histogram, Registry } from "prom-client";
import type { readConfig } from "./config.js";

type Failure = { code: string; stage?: string };
type ErrorEvent = Failure & { error_id: string; method: string; route: string; status: number; duration_ms: number };
const failures = new WeakMap<FastifyReply, Failure>();
const outcomes = ["success", "error", "cancelled"] as const;
const investigationKinds = ["server", "stream"] as const;
const tracked = (route: string) => /^\/api\/(?!health(?:\/|$)|admin(?:\/|$)|crawler(?:\/|$))[^*]+$/.test(route);
export const requestId = () => "ep-" + randomBytes(12).toString("hex");

export function markFailure(reply: FastifyReply, code: string, stage?: string) {
	failures.set(reply, { code, stage });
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
	const target = config.OBSERVABILITY_LOKI_URL && new URL("/loki/api/v1/push", config.OBSERVABILITY_LOKI_URL);
	let queued: [string, string][] = [];
	let inFlight = false;
	let timestamp = 0n;

	async function push() {
		if (!target || inFlight || !queued.length) return;
		inFlight = true;
		const batch = queued.splice(0, 100);
		try {
			const response = await fetch(target, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ streams: [{ stream: { service: "everyday-policy", level: "error" }, values: batch }] }),
				signal: AbortSignal.timeout(3000)
			});
			if (!response.ok) throw new Error("Loki HTTP " + response.status);
		} catch {
			queued = [...batch, ...queued].slice(-500);
			app.log.warn({ queued: queued.length }, "Error telemetry delivery pending");
		} finally {
			inFlight = false;
		}
	}

	app.addHook("onRoute", route => {
		if (!tracked(route.url)) return;
		for (const method of [route.method].flat()) {
			for (const outcome of outcomes) count.inc({ method, route: route.url, outcome }, 0);
			for (const kind of investigationKinds) investigations.inc({ method, route: route.url, kind }, 0);
		}
	});
	app.addHook("onRequest", async (request, reply) => {
		reply.header("x-request-id", request.id);
		const route = request.routeOptions.url ?? "";
		if (!tracked(route)) return;
		const start = performance.now();
		let recorded = false;
		function finish() {
			if (recorded) return;
			recorded = true;
			const status = reply.raw.statusCode;
			const failure = failures.get(reply);
			const finished = reply.raw.writableFinished;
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
			if (outcome !== "error") return;
			const event: ErrorEvent = { error_id: request.id, method: request.method, route, status, duration_ms: durationMs, ...(failure ?? { code: "http_" + status }) };
			request.log.warn(event, "Public API request failed");
			if (!target) return;
			const now = BigInt(Date.now()) * 1_000_000n;
			timestamp = now > timestamp ? now : timestamp + 1n;
			if (queued.length === 500) queued.shift();
			queued.push([timestamp.toString(), JSON.stringify(event)]);
		}
		reply.raw.once("finish", finish);
		reply.raw.once("close", finish);
	});
	app.addHook("onSend", async (request, reply, body) => {
		if (reply.statusCode >= 400) reply.header("x-error-id", request.id);
		return body;
	});

	if (target) {
		const interval = setInterval(() => void push(), 2000);
		interval.unref();
		app.addHook("onClose", async () => {
			clearInterval(interval);
			await push();
		});
	}
	if (!config.OBSERVABILITY_METRICS_PORT) return;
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
}
