import type { FastifyInstance, FastifyRequest } from "fastify";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";
import { problem, readModel, type ApiModels } from "../../validation.js";
import { sessionOptions } from "../accounts/routes.js";
import { apiModels } from "../ai/api-client.js";
import { readApiKey, removeApiKey, saveApiKey } from "../ai/api-keys.js";
import { ClaudeLogin, isClaudeAuthorizationCode } from "../ai/claude-login.js";
import { modelOption, nativeModels } from "../ai/model-catalog.js";
import { NativeRunError, providerSchema, runNative } from "../ai/native.js";
import { isApiProvider, type ApiProvider } from "../ai/providers.js";
import { readSettings, writeSettings } from "../ai/settings.js";
import { CodexLogin } from "./codex.js";

const adminCookie = "policy_admin";
const ttl = 60 * 60;
const prefix = "/api/admin";

class ModelSelectionError extends Error {
	constructor(
		readonly status: 400 | 409 | 503,
		message: string
	) {
		super(message);
	}
}

export function registerAdminRoutes(app: FastifyInstance, db: Pool, config: { secure: boolean; master?: string; codexHome?: string }) {
	const master = config.master;
	const codex = new CodexLogin(config.codexHome);
	const claude = new ClaudeLogin();
	const catalog = new Map<ApiModels["Provider"], { expires: number; pending: Promise<ApiModels["AiModelOption"][]> }>();

	async function apiStatus(provider: ApiProvider): Promise<ApiModels["ProviderStatus"]> {
		return { provider, state: (await readApiKey(provider)) ? "configured" : "unavailable" };
	}

	async function availableModels(provider: ApiModels["Provider"], owner: string) {
		if (isApiProvider(provider)) {
			if (!(await readApiKey(provider))) throw new ModelSelectionError(409, "請先在管理頁儲存這個服務的 API 金鑰。");
		} else {
			const status = await (provider === "codex" ? codex : claude).status(owner);
			if (status.state !== "connected") throw new ModelSelectionError(409, "請先登入選用的 AI 服務。");
		}
		let cached = catalog.get(provider);
		if (!cached || cached.expires <= Date.now()) {
			cached = { expires: Date.now() + 30_000, pending: isApiProvider(provider) ? apiModels(provider) : nativeModels(provider) };
			catalog.set(provider, cached);
		}
		try {
			return await cached.pending;
		} catch (error) {
			if (catalog.get(provider) === cached) catalog.delete(provider);
			if (error instanceof NativeRunError && error.reason === "api_key" && isApiProvider(provider)) {
				throw new ModelSelectionError(409, "無法取得模型清單，請檢查 API 金鑰和權限。");
			}
			throw new ModelSelectionError(503, "暫時無法取得此帳號的模型清單，請重試。");
		}
	}

	async function validateSetting(setting: ApiModels["AiTaskSetting"], owner: string) {
		const models = await availableModels(setting.provider, owner);
		const model = modelOption(models, setting.model);
		if ((setting.model || isApiProvider(setting.provider)) && !model) throw new ModelSelectionError(400, "請從目前帳號的模型清單選擇模型。");
		if (setting.effort && !model?.efforts.includes(setting.effort)) throw new ModelSelectionError(400, "這個模型未提供所選的 Thinking 程度。");
	}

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
		return reply.send([await codex.status(owner), await claude.status(owner), await apiStatus("openai"), await apiStatus("anthropic")]);
	});

	app.put<{ Params: { provider: string } }>(prefix + "/providers/:provider/key", { bodyLimit: 2048, config: { rateLimit: { max: 6, timeWindow: "1 minute" } } }, async (request, reply) => {
		const owner = await admin(request);
		if (!owner) return problem(reply, 401, "admin_required", "請先登入管理頁");
		const parsed = providerSchema.safeParse(request.params.provider);
		if (!parsed.success || !isApiProvider(parsed.data)) return problem(reply, 400, "provider_missing", "這個服務不支援 API 金鑰");
		const provider = parsed.data;
		const key = readModel("ProviderKey", request.body)?.key.trim();
		if (!key || !/^[!-~]+$/.test(key) || (provider === "openai" ? key.startsWith("sk-ant-") : !key.startsWith("sk-ant-"))) {
			return problem(reply, 400, "invalid_api_key", "請確認金鑰完整，並選擇對應的 API 服務。");
		}
		return withOwnerLock("key:" + provider, async () => {
			let models: ApiModels["AiModelOption"][];
			try {
				models = await apiModels(provider, key);
			} catch (error) {
				if (error instanceof NativeRunError && error.reason === "api_key") return problem(reply, 409, "api_key_rejected", "金鑰無效或沒有讀取模型清單的權限，原設定已保留。");
				return problem(reply, 503, "models_unavailable", "未取得可用的模型清單，請稍後再試。原設定已保留。");
			}
			if ((await admin(request)) !== owner) return problem(reply, 401, "admin_required", "請先登入管理頁");
			await saveApiKey(provider, key);
			catalog.set(provider, { expires: Date.now() + 30_000, pending: Promise.resolve(models) });
			return reply.code(204).send();
		});
	});

	app.delete<{ Params: { provider: string } }>(prefix + "/providers/:provider/key", async (request, reply) => {
		const owner = await admin(request);
		if (!owner) return problem(reply, 401, "admin_required", "請先登入管理頁");
		const parsed = providerSchema.safeParse(request.params.provider);
		if (!parsed.success || !isApiProvider(parsed.data)) return problem(reply, 400, "provider_missing", "這個服務不支援 API 金鑰");
		const provider = parsed.data;
		return withOwnerLock("key:" + provider, async () => {
			if ((await admin(request)) !== owner) return problem(reply, 401, "admin_required", "請先登入管理頁");
			await removeApiKey(provider);
			catalog.delete(provider);
			return reply.code(204).send();
		});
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
		else return problem(reply, 404, "provider_missing", "這個服務不支援登出");
		return reply.code(204).send();
	});

	app.get(prefix + "/models", async (request, reply) => {
		if (!(await admin(request))) return problem(reply, 401, "admin_required", "請先登入管理頁");
		return reply.send(await readSettings(db));
	});

	app.get<{ Params: { provider: string } }>(prefix + "/providers/:provider/models", async (request, reply) => {
		const owner = await admin(request);
		if (!owner) return problem(reply, 401, "admin_required", "請先登入管理頁");
		const provider = providerSchema.safeParse(request.params.provider);
		if (!provider.success) return problem(reply, 400, "provider_missing", "找不到這個服務");
		try {
			return await availableModels(provider.data, owner);
		} catch (error) {
			if (error instanceof ModelSelectionError) return problem(reply, error.status, "models_unavailable", error.message);
			throw error;
		}
	});

	app.put(prefix + "/models", async (request, reply) => {
		const owner = await admin(request);
		if (!owner) return problem(reply, 401, "admin_required", "請先登入管理頁");
		const settings = Array.isArray(request.body) ? request.body.flatMap(item => readModel("AiTaskSetting", item) ?? []) : [];
		if (!settings.length || settings.length !== (request.body as unknown[]).length || new Set(settings.map(item => item.task)).size !== settings.length) {
			return problem(reply, 400, "models", "設定有誤");
		}
		try {
			await Promise.all(settings.map(setting => validateSetting(setting, owner)));
		} catch (error) {
			if (error instanceof ModelSelectionError) return problem(reply, error.status, "model_selection", error.message);
			throw error;
		}
		return reply.send(await writeSettings(db, settings));
	});

	app.post(prefix + "/models/test", { config: { rateLimit: { max: 6, timeWindow: "1 minute" } } }, async (request, reply) => {
		const owner = await admin(request);
		if (!owner) return problem(reply, 401, "admin_required", "請先登入管理頁");
		const setting = readModel("AiTaskSetting", request.body);
		if (!setting) return problem(reply, 400, "models", "請選擇要測試的設定。");
		try {
			await validateSetting(setting, owner);
		} catch (error) {
			if (error instanceof ModelSelectionError) return problem(reply, error.status, "model_selection", error.message);
			throw error;
		}

		const started = performance.now();
		const controller = new AbortController();
		const abort = () => controller.abort();
		reply.raw.once("close", abort);
		try {
			const answer = await runNative(setting.provider, 'Reply with JSON containing a single field "reply" and the value "AI 連線正常".', {
				model: setting.model,
				effort: setting.effort,
				schema: { type: "object", properties: { reply: { type: "string" } }, required: ["reply"], additionalProperties: false },
				timeoutMs: 45_000,
				signal: controller.signal
			});
			const result = readModel("AiTestResult", { reply: (answer as { reply?: unknown } | null)?.reply, elapsedMs: Math.round(performance.now() - started) });
			if (result?.reply.trim()) return result;
			return problem(reply, 503, "model_test_empty", "模型沒有傳回可用的測試回覆。");
		} catch (error) {
			if (error instanceof NativeRunError) {
				if (error.reason === "api_key") return problem(reply, 409, "model_api_key", "請檢查管理頁的 API 金鑰與模型存取權限。");
				if (error.reason === "api_unavailable") return problem(reply, 503, "model_test_unavailable", "API 未傳回可用的回覆，請確認模型設定或稍後再試。");
				if (error.reason === "not_signed_in") return problem(reply, 409, "model_not_signed_in", "AI 服務授權已失效，請重新登入。");
				if (error.reason === "timeout") return problem(reply, 503, "model_test_timeout", "等待模型回覆已逾時，請稍後再試。");
				if (error.reason === "policy_tools_not_authorized") return problem(reply, 503, "policy_tools_not_authorized", "政策資料查詢尚未取得授權。");
				if (error.reason === "schema_rejected") return problem(reply, 503, "model_schema_rejected", "模型沒有接受測試要求的回覆格式。");
				const window = error.limit?.rateLimitType === "seven_day" ? "本週" : "目前";
				const epoch = error.limit?.resetsAt;
				const reset =
					typeof epoch === "number" && Number.isFinite(epoch) && epoch > Date.now() / 1000 && epoch < 1e11
						? `預計 ${new Intl.DateTimeFormat("zh-TW", { timeZone: "Asia/Taipei", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(epoch * 1000)} 重置（台灣時間）。`
						: "";
				const name = { claude: "Claude", codex: "Codex", openai: "OpenAI API", anthropic: "Anthropic API" }[setting.provider];
				return problem(reply, 429, "model_provider_limit", `${name} ${window}用量已達上限。${reset}`);
			}
			return problem(reply, 503, "model_test_unavailable", "AI 服務未傳回可用的測試回覆，請確認模型設定後再試一次。");
		} finally {
			reply.raw.off("close", abort);
		}
	});
}
