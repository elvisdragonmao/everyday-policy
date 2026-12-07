import type { FastifyInstance, FastifyRequest } from "fastify";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";
import { problem, readModel, type ApiModels } from "../../validation.js";
import { sessionOptions } from "../accounts/routes.js";
import { CodexLogin } from "./codex.js";

const adminCookie = "policy_admin";
const ttl = 60 * 60;
const prefix = "/api/admin";

export function registerAdminRoutes(app: FastifyInstance, db: Pool, config: { secure: boolean; master?: string; codexHome?: string; claudeEnabled: boolean }) {
	const master = config.master;
	const codex = new CodexLogin(config.codexHome);
	const options = sessionOptions(config.secure, ttl);
	const hash = (token: string) =>
		createHmac("sha256", master ?? "")
			.update(token)
			.digest("hex");
	const passwordFingerprint = (password: string) => createHmac("sha256", "everyday-policy-admin").update(password).digest();
	const fingerprint = master ? passwordFingerprint(master) : undefined;

	async function admin(request: FastifyRequest) {
		const token = request.cookies[adminCookie];
		if (!master || !token) return;
		const digest = hash(token);
		const { rowCount } = await db.query("SELECT 1 FROM app_admin_session WHERE token_hash = $1 AND expires_at > now()", [digest]);
		if (rowCount) return digest;
	}

	app.addHook("onClose", async () => codex.stop());
	app.post(prefix + "/session", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
		if (!fingerprint) return problem(reply, 503, "admin_disabled", "管理功能尚未設定");
		const credentials = readModel("AdminCredentials", request.body);
		if (!credentials) return problem(reply, 400, "bad_credentials", "請輸入管理密碼");
		if (!timingSafeEqual(passwordFingerprint(credentials.password), fingerprint)) {
			return problem(reply, 401, "invalid_login", "管理密碼不正確");
		}
		const old = request.cookies[adminCookie];
		const token = randomBytes(32).toString("base64url");
		if (old) codex.stop(hash(old));
		await db.query("DELETE FROM app_admin_session WHERE expires_at <= now() OR token_hash = $1", [old ? hash(old) : ""]);
		await db.query("INSERT INTO app_admin_session(token_hash, expires_at) VALUES ($1, now() + make_interval(secs => $2))", [hash(token), ttl]);
		return reply.setCookie(adminCookie, token, options).code(204).send();
	});

	app.delete(prefix + "/session", async (request, reply) => {
		const owner = await admin(request);
		if (owner) {
			codex.stop(owner);
			await db.query("DELETE FROM app_admin_session WHERE token_hash = $1", [owner]);
		}
		return reply.clearCookie(adminCookie, options).code(204).send();
	});

	app.get(prefix + "/providers", async (request, reply) => {
		const owner = await admin(request);
		if (!owner) return problem(reply, 401, "admin_required", "請先登入管理頁");
		const claude: ApiModels["ProviderStatus"] = { provider: "claude", state: config.claudeEnabled ? "ready" : "unavailable" };
		return reply.send([await codex.status(owner), claude]);
	});

	app.post<{ Params: { provider: string } }>(
		prefix + "/providers/:provider/authorize",
		{
			config: { rateLimit: { max: 6, timeWindow: "1 minute" } }
		},
		async (request, reply) => {
			const owner = await admin(request);
			if (!owner) return problem(reply, 401, "admin_required", "請先登入管理頁");
			if (request.params.provider !== "codex") return problem(reply, 503, "provider_unavailable", "請在伺服器設定 Claude API 金鑰");
			const status = await codex.status(owner);
			if (status.state === "unavailable") return problem(reply, 503, "provider_unavailable", "伺服器尚未設定 Codex");
			if (status.state === "connected") return reply.send(status);
			if (!codex.start(owner)) return problem(reply, 409, "authorization_running", "登入進行中");
			return reply.send(await codex.status(owner));
		}
	);
}
