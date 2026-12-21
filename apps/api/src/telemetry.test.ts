import fastify from "fastify";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { context, diagnose, observeTask, record, type LogEvent } from "./diagnostics.js";
import { observeModel } from "./features/ai/usage.js";
import * as tools from "./features/pages/card-tools.js";
import { drawCards } from "./features/pages/digest.js";
import { markFailure, registerTelemetry, requestId } from "./telemetry.js";

test("diagnostics keep a safe cause and code locations, never arbitrary payloads", () => {
	const err = new Error("chrome_crashpad_handler: --database is required\npassword=private");
	err.stack = "Error: password=private\n    at launch (/app/dist/features/pages/card-check.js:14:26)\n    at secret (/tmp/private:12:20)";
	expect(diagnose(err)).toMatchObject({ component: "chromium", cause: "chromium_crashpad", stack: ["features/pages/card-check.js:14:26"] });
	expect(JSON.stringify(diagnose(err))).not.toMatch(/private|secret|password/);
	expect(JSON.stringify(diagnose(new TypeError("private token")))).not.toContain("private");
});

test("two concurrent requests retain separate IDs, one failed stream and one job failing after the response", async () => {
	const app = fastify({ genReqId: requestId, requestIdHeader: false });
	const dir = await mkdtemp(join(tmpdir(), "ep-logs-"));
	try {
		const { metrics } = await registerTelemetry(app, { NODE_ENV: "test", PGHOST: "localhost", PGPORT: 5432, DEMO_DATA: false, POSTGRES_PASSWORD: "unused", OBSERVABILITY_LOG_DIR: dir });
		let background: Promise<unknown> | undefined;
		app.post("/api/digests", async (req, reply) => {
			const { signal } = new AbortController();
			if (req.body === "private") {
				background = observeTask("digests", signal, async () => {
					await new Promise(resolve => setTimeout(resolve, 20));
					record("card_retry", "info", { attempt: 2 });
					throw new Error("private");
				}).catch(() => undefined);
				return { ok: true };
			}
			reply.hijack();
			reply.raw.writeHead(200);
			const id = markFailure(reply, "generation_failed", "checking", new Error("browserType.launch: private"));
			reply.raw.end(JSON.stringify({ id }));
		});
		const [a, b] = await Promise.all(
			["private", "stream"].map(payload => app.inject({ url: "/api/digests?private", method: "POST", payload, headers: { "content-type": "text/plain", "x-request-id": "private" } }))
		);
		await background;
		await app.close();
		const contents = await readFile(join(dir, (await readdir(dir))[0]!), "utf8");
		const rows = contents
			.trim()
			.split("\n")
			.map(line => JSON.parse(line) as LogEvent);
		expect(contents).not.toContain("private");
		expect(rows.find(r => r.event === "task_finished")).toMatchObject({ outcome: "error", job_id: a!.headers["x-request-id"], request_id: a!.headers["x-request-id"] });
		expect(rows.find(r => r.event === "http_finished" && r.status === 200 && r.outcome === "error")).toMatchObject({ error_id: b!.json().id, cause: "chromium_launch_failed", stage: "checking" });
		expect((await metrics.dropped.get()).values[0]!.value).toBe(0);
		expect(rows.filter(r => r.event === "task_finished")).toHaveLength(1);
	} finally {
		await app.close();
		await rm(dir, { recursive: true, force: true });
	}
});

test("card renderer outage preserves the digest and skips paid drawing", async () => {
	const probe = vi.spyOn(tools, "checkRenderer").mockRejectedValue(new Error("browserType.launch"));
	try {
		const draw = vi.fn();
		const fallback = await drawCards([{ words: { topic: "測試", figure: "", point: "保留文字", detail: "" }, evidence: "test" }], draw);
		expect(fallback).toEqual([undefined]);
		expect(draw).not.toHaveBeenCalled();
	} finally {
		probe.mockRestore();
	}
});

test("model telemetry sums API rounds, counts cached input and drops untrusted tool names", async () => {
	const rows: LogEvent[] = [];
	await context.run({ write: r => rows.push(r), request_id: "ep-test", method: "POST", route: "/api/analysis" }, () =>
		observeModel("anthropic", {}, async opts => {
			opts.onUsage?.({ input_tokens: 10, cache_creation_input_tokens: 2, cache_read_input_tokens: 5, output_tokens: 3 });
			opts.onUsage?.({ input_tokens: 2, output_tokens: 10 }, 0.01);
			opts.onEvent?.({ kind: "tool", name: "private" });
		})
	);
	expect(rows.at(-1)).toMatchObject({ input_tokens: 19, output_tokens: 13, cost_usd: 0.01, outcome: "success" });
	expect(JSON.stringify(rows)).not.toContain("private");
});
