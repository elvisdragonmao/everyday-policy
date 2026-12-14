import type { FastifyInstance, FastifyRequest } from "fastify";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";
import { problem, readModel, type ApiModels } from "../../validation.js";
import { sessionOptions } from "../accounts/routes.js";
import { ClaudeLogin, isClaudeAuthorizationCode } from "../ai/claude-login.js";
import { readSettings, writeSettings } from "../ai/settings.js";
import { CodexLogin } from "./codex.js";

const adminCookie = "policy_admin";
const ttl = 60 * 60;
const prefix = "/api/admin";

export function registerAdminRoutes(app: FastifyInstance, db: Pool, config: { secure: boolean; master?: string; codexHome?: string }) {
	const master = config.master;
	const codex = new CodexLogin(config.codexHome);
	const claude = new ClaudeLogin();
	const options = sessionOptions(config.secure, ttl);
	const hash = (token: string) =>
		createHmac("sha256", master ?? "")
			.update(token)
			.digest("hex");
	const passwordFingerprint = (password: string) => createHmac("sha256", "everyday-policy-admin").update(password).digest();
	const fingerprint = master ? passwordFingerprint(master) : undefined;

	const owners = new Map<string, Promise<void>>();
	async function withOwnerLock<T>(owner: string, work: () => Promise<T>): Promise<T> {
		const previous = owners.get(owner);
		let release!: () => void;
		const pending = new Promise<void>(resolve => {
			release = resolve;
		});
		owners.set(owner, pending);
		await previous;
		try {
			return await work();
		} finally {
			if (owners.get(owner) === pending) owners.delete(owner);
			release();
		}
	}

	async function admin(request: FastifyRequest) {
		const token = request.cookies[adminCookie];
		if (!master || !token) return;
		const digest = hash(token);
		const { rowCount } = await db.query("SELECT 1 FROM app_admin_session WHERE token_hash = $1 AND expires_at > now()", [digest]);
		if (rowCount) return digest;
	}

	app.addHook("onClose", async () => {
		codex.stop();
		claude.stop();
	});
	app.post(prefix + "/session", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
		if (!fingerprint) return problem(reply, 503, "admin_disabled", "管理功能尚未設定");
		const credentials = readModel("AdminCredentials", request.body);
		if (!credentials) return problem(reply, 400, "bad_credentials", "請輸入管理密碼");
		if (!timingSafeEqual(passwordFingerprint(credentials.password), fingerprint)) {
			return problem(reply, 401, "invalid_login", "管理密碼不正確");
		}
		const old = request.cookies[adminCookie];
		const token = randomBytes(32).toString("base64url");

		const oldOwner = old ? hash(old) : "";
		await withOwnerLock(oldOwner, async () => {
			await db.query(
				`WITH revoked AS (
					DELETE FROM app_admin_session WHERE expires_at <= now() OR token_hash=$1
				)
				INSERT INTO app_admin_session(token_hash, expires_at) VALUES ($2, now() + make_interval(secs => $3))`,
				[oldOwner, hash(token), ttl]
			);
			if (oldOwner) {
				codex.stop(oldOwner);
				claude.stop(oldOwner);
			}
		});
		return reply.setCookie(adminCookie, token, options).code(204).send();
	});

	app.delete(prefix + "/session", async (request, reply) => {
		const owner = await admin(request);
		if (owner) {
			await withOwnerLock(owner, async () => {
				await db.query("DELETE FROM app_admin_session WHERE token_hash = $1", [owner]);
				codex.stop(owner);
				claude.stop(owner);
			});
		}
		return reply.clearCookie(adminCookie, options).code(204).send();
	});

	app.get(prefix + "/providers", async (request, reply) => {
		const owner = await admin(request);
		if (!owner) return problem(reply, 401, "admin_required", "請先登入管理頁");
		return reply.send([await codex.status(owner), await claude.status(owner)]);
	});

	app.post<{ Params: { provider: string } }>(
		prefix + "/providers/:provider/authorize",
		{
			config: { rateLimit: { max: 6, timeWindow: "1 minute" } }
		},
		async (request, reply) => {
			const owner = await admin(request);
			if (!owner) return problem(reply, 401, "admin_required", "請先登入管理頁");
			if (request.params.provider === "claude") {
				return withOwnerLock(owner, async () => {
					const status = await claude.status(owner);
					if (status.state === "unavailable") return problem(reply, 503, "provider_unavailable", "伺服器尚未設定 Claude（CLAUDE_CONFIG_DIR）");
					if (status.state === "connected") return reply.send(status);
					if (!claude.start(owner)) return problem(reply, 409, "authorization_running", "登入進行中");
					return reply.send(await claude.status(owner));
				});
			}
			if (request.params.provider !== "codex") return problem(reply, 404, "provider_missing", "找不到這個服務");
			return withOwnerLock(owner, async () => {
				const status = await codex.status(owner);
				if ((await admin(request)) !== owner) return problem(reply, 401, "admin_required", "請先登入管理頁");
				if (status.state === "unavailable") return problem(reply, 503, "provider_unavailable", "伺服器尚未設定 Codex");
				if (status.state === "connected") return reply.send(status);
				if (!codex.start(owner)) return problem(reply, 409, "authorization_running", "登入進行中");
				return reply.send(await codex.status(owner));
			});
		}
	);

	app.post<{ Params: { provider: string } }>(prefix + "/providers/:provider/code", { config: { rateLimit: { max: 6, timeWindow: "1 minute" } } }, async (request, reply) => {
		const owner = await admin(request);
		if (!owner) return problem(reply, 401, "admin_required", "請先登入管理頁");
		const body = readModel("AuthorizationCode", request.body);
		if (request.params.provider !== "claude" || !body || !isClaudeAuthorizationCode(body.code)) {
			return problem(reply, 400, "code", "請複製並貼上包含 # 的完整 Claude 授權碼。");
		}
		if (!claude.submit(owner, body.code)) return problem(reply, 409, "authorization_missing", "請重新開始登入");
		return reply.send(await claude.status(owner));
	});

	app.delete<{ Params: { provider: string } }>(prefix + "/providers/:provider/authorize", async (request, reply) => {
		const owner = await admin(request);
		if (!owner) return problem(reply, 401, "admin_required", "請先登入管理頁");
		if (request.params.provider === "claude") await claude.signOut();
		else if (request.params.provider === "codex") await codex.signOut();
		return reply.code(204).send();
	});

	app.get(prefix + "/models", async (request, reply) => {
		if (!(await admin(request))) return problem(reply, 401, "admin_required", "請先登入管理頁");
		return reply.send(await readSettings(db));
	});

	app.put(prefix + "/models", async (request, reply) => {
		if (!(await admin(request))) return problem(reply, 401, "admin_required", "請先登入管理頁");
		const settings = Array.isArray(request.body) ? request.body.map(item => readModel("AiTaskSetting", item)) : [];
		if (!settings.length || settings.some(item => !item)) return problem(reply, 400, "models", "設定有誤");
		return reply.send(await writeSettings(db, settings as ApiModels["AiTaskSetting"][]));
	});
}
