import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import fastify from "fastify";
import type { readConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { diagnose } from "./diagnostics.js";
import { registerAccountRoutes } from "./features/accounts/routes.js";
import { registerAdminRoutes } from "./features/admin/routes.js";
import { registerCardRoutes } from "./features/cards/routes.js";
import { registerCrawlerRoutes } from "./features/crawler/routes.js";
import { registerHealthRoutes } from "./features/health/routes.js";
import { registerPageRoutes } from "./features/pages/routes.js";
import { photoStorage, registerPhotoRoutes } from "./features/policies/photo-covers.js";
import { registerPolicyRoutes } from "./features/policies/routes.js";
import { registerQuizRoutes } from "./features/quiz/routes.js";
import { registerTimelineRoutes } from "./features/timeline/routes.js";
import { loadProxy } from "./proxy.js";
import { registerTelemetry, requestId } from "./telemetry.js";
import { jsonError, problem } from "./validation.js";

export async function createApp(config: ReturnType<typeof readConfig>) {
	const proxy = await loadProxy(config.TRUST_PROXY_HOST);
	const app = fastify({ logger: true, trustProxy: proxy.trustProxy, genReqId: requestId, requestIdHeader: false });
	const database = createPool(config);
	const monitor = await registerTelemetry(app, config);

	database.on("error", error => monitor.write({ event: "database_connection_failed", level: "error", stage: "postgres", ...diagnose(error) }));
	app.addHook("onClose", async () => database.end());

	await app.register(cookie);
	await app.register(rateLimit, {
		global: false,
		keyGenerator: proxy.rateKey,
		errorResponseBuilder: () => ({ statusCode: 429, code: "rate_limit", message: "操作太頻繁，請稍後再試" })
	});
	app.addHook("onRequest", async (request, reply) => {
		if (request.url.startsWith("/api/")) reply.header("cache-control", "no-store");
		if (["GET", "HEAD", "OPTIONS"].includes(request.method) || !request.url.startsWith("/api/")) return;
		const origin = request.headers.origin;
		if (request.headers["sec-fetch-site"] === "cross-site" || (origin && origin !== `http://${request.host}` && origin !== `https://${request.host}`)) {
			return problem(reply, 403, "origin_forbidden", "請從日常政策所提交");
		}
	});
	app.setErrorHandler((error, _request, reply) => {
		const status = (error as { statusCode?: number }).statusCode ?? 500;
		if (status === 429) return problem(reply, 429, "rate_limit", "操作太頻繁，請稍後再試");
		if (status >= 400 && status < 500) return problem(reply, status, "invalid_request", error instanceof Error ? error.message : "輸入有誤");
		return jsonError(reply, error);
	});

	registerHealthRoutes(app, database, monitor, config.NODE_ENV === "production" && Boolean(process.env.CHROMIUM_PATH));
	registerAccountRoutes(app, database, config.NODE_ENV === "production");
	registerAdminRoutes(app, database, {
		secure: config.NODE_ENV === "production",
		master: config.ADMIN_MASTER_PASSWORD,
		codexHome: config.CODEX_HOME
	});
	const storage = await photoStorage(config);
	if (storage) registerPhotoRoutes(app, database, storage);
	const demo = config.DEMO_DATA ?? config.NODE_ENV !== "production";
	registerPolicyRoutes(app, database, demo, config.NODE_ENV !== "test");
	registerPageRoutes(app, database, demo, storage);
	registerCardRoutes(app, database);
	registerQuizRoutes(app, database, config.NODE_ENV === "production");
	registerTimelineRoutes(app, database);
	registerCrawlerRoutes(app);

	if (config.WEB_ROOT) {
		app.register(fastifyStatic, { root: config.WEB_ROOT, index: false });
		app.get("/api-docs", async (_request, reply) => reply.redirect("/api-docs/"));
		app.get("/api-docs/", async (_request, reply) => reply.sendFile("api-docs/index.html", { cacheControl: false }));
		for (const route of ["/", "/analysis", "/explore", "/daily/:feature", "/daily/:feature/:id", "/policies/:id", "/pages/:id", "/following", "/me", "/login", "/register", "/admin"]) {
			app.get(route, async (_request, reply) => reply.sendFile("index.html", { cacheControl: false }));
		}
	}

	return app;
}
