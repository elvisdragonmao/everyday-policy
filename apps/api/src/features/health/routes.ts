import type { Health } from "@everyday-policy/contracts";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { diagnose } from "../../diagnostics.js";
import type { registerTelemetry } from "../../telemetry.js";
import { checkRenderer, closeCardBrowser } from "../pages/card-tools.js";

export function registerHealthRoutes(app: FastifyInstance, database: Pool, monitor: Awaited<ReturnType<typeof registerTelemetry>>, probeBrowser: boolean) {
	let rendererOK = !probeBrowser;
	let timer: NodeJS.Timeout | undefined;
	let pending: Promise<void> | undefined;
	async function probe() {
		try {
			await checkRenderer();
			rendererOK = true;
		} catch (error) {
			rendererOK = false;
			monitor.write({ event: "probe_failed", level: "error", stage: "renderer", ...diagnose(error) });
			await closeCardBrowser().catch(() => {});
		}
		monitor.metrics.health.set({ component: "chromium" }, Number(rendererOK));
	}
	// Cache the expensive probe. A public health request must not launch a browser.
	if (probeBrowser) {
		app.addHook("onReady", async () => {
			await probe();
			timer = setInterval(() => {
				pending ??= probe().finally(() => {
					pending = undefined;
				});
			}, 60000);
			timer.unref();
		});
		app.addHook("onClose", async () => {
			clearInterval(timer);
			await pending;
			await closeCardBrowser();
		});
	}
	app.get<{ Reply: Health }>("/api/health", async (_request, reply) => {
		reply.header("cache-control", "no-store");
		try {
			await database.query("SELECT 1");
			monitor.metrics.health.set({ component: "postgres" }, 1);
			if (rendererOK) return { status: "ok" };
		} catch (error) {
			monitor.metrics.health.set({ component: "postgres" }, 0);
			monitor.write({ event: "probe_failed", level: "error", stage: "postgres", ...diagnose(error) });
		}
		return reply.code(503).send({ status: "unavailable" });
	});
}
