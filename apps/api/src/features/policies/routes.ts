import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { markFailure } from "../../telemetry.js";
import { problem, readModel, type ApiModels } from "../../validation.js";
import { currentAccount } from "../accounts/routes.js";
import { validImage } from "../ai/image.js";
import { NativeRunError } from "../ai/native.js";
import { registerReactions } from "../pages/reactions.js";
import { analyzeScope } from "../pages/scope.js";
import { listQuestionPages, pageId, questionPage } from "../pages/store.js";
import { Catalog, isPolicyId } from "./catalog.js";
import { cardWithPhoto, pageWithPhoto, readPhotos } from "./photo-covers.js";

/** Tests can disable model execution without invoking an external provider. */
export function registerPolicyRoutes(app: FastifyInstance, db: Pool, demo: boolean, model = true, photoCovers = false) {
	const catalog = new Catalog(db, demo);
	const photos = () => (photoCovers ? readPhotos(db) : Promise.resolve([]));

	app.get<{ Querystring: { q?: string; category?: string } }>(
		"/api/policies",
		{ schema: { querystring: { type: "object", properties: { q: { type: "string", maxLength: 200 }, category: { type: "string", maxLength: 80 } } } } },
		async request => {
			const query = request.query.q?.trim() ?? "";
			const category = request.query.category ?? "";
			const [pages, policies, available] = await Promise.all([listQuestionPages(db, query, category), catalog.list(query, category), photos()]);
			return [...pages, ...policies].slice(0, 100).map(card => cardWithPhoto(card, available));
		}
	);
	app.get<{ Params: { id: string } }>("/api/policies/:id", async (request, reply) => {
		const page = await catalog.page(request.params.id);
		if (!page) return problem(reply, 404, "policy_missing", "找不到這項政策");
		return reply.send(pageWithPhoto(page, await photos()));
	});
	app.get<{ Params: { id: string } }>("/api/policy-covers/:id", async (request, reply) => {
		const cover = await catalog.cover(request.params.id);
		if (!cover) return problem(reply, 404, "cover_missing", "找不到政策封面");
		const etag = `"${cover.checksum}"`;
		reply.header("cache-control", "public, max-age=300").header("etag", etag);
		if (request.headers["if-none-match"] === etag) return reply.code(304).send();
		return reply.type("image/webp").send(cover.image);
	});

	registerReactions(app, db, "policies", id => catalog.page(id));

	app.post("/api/analysis", { bodyLimit: 2_200_000, config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入再開始分析");
		const body = readModel("AnalysisRequest", request.body);
		if (!body || (!body.description.trim() && !body.image)) return problem(reply, 400, "description", "請先輸入內容");
		if (body.image && !validImage(body.image)) return problem(reply, 400, "image", "請上傳 JPG、PNG 或 WebP 圖片");
		// A description narrows the policy search when someone attaches a picture.
		if (body.image && !body.description.trim()) return problem(reply, 400, "image_description", "請用文字或語音補充圖片中想了解的內容");
		if (body.answers?.some(answer => !answer.trim() || answer.length > 160)) return problem(reply, 400, "answer", "聚焦選項有誤");
		if (!model) return problem(reply, 503, "analysis_unavailable", "AI 分析服務尚未啟用");
		const input = { ...body, description: body.description.trim() };
		const controller = new AbortController();
		const abort = () => controller.abort();
		reply.raw.once("close", abort);
		let result: ApiModels["AnalysisResult"];
		try {
			result = await analyzeScope(db, catalog, input, controller.signal);
		} catch (error) {
			if (!controller.signal.aborted) request.log.warn({ err: error }, "Policy analysis model unavailable");
			const reason = error instanceof NativeRunError ? error.reason : "analysis_unavailable";
			const disconnected = reason === "not_signed_in";
			const errorId = markFailure(reply, reason, "scope");
			return reply.code(503).send({ code: "analysis_unavailable", errorId, message: disconnected ? "AI 分析尚未連線，請通知管理員連結模型帳號。" : "AI 分析服務暫時無法使用，請稍後再試。" });
		} finally {
			reply.raw.off("close", abort);
		}
		reply.header("x-policy-analysis-source", "model");
		const first = result.policies[0];
		const page = first?.id.startsWith("page-") ? pageId(first.id) : undefined;
		const newAnalysis = !body.answers?.length && !body.context?.length;
		await db.query(
			`WITH counters AS (
						UPDATE app_account SET analysis_count=analysis_count+$1, voice_count=voice_count+$2
						WHERE id=$3 RETURNING id
					)
					INSERT INTO app_analysis (account_id,title,input,policy_id,question_page_id)
					SELECT id,$4,$5,$6,$7 FROM counters WHERE $6::bigint IS NOT NULL OR $7::bigint IS NOT NULL`,
			[Number(newAnalysis), Number(newAnalysis && body.input === "voice"), account.id, first?.title ?? "", body.input, page ? null : (first?.id ?? null), page ?? null]
		);
		const available = await photos();
		return reply.send({ ...result, policies: result.policies.map(card => cardWithPhoto(card, available)) });
	});

	app.get("/api/account/history", async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入");
		const { rows } = await db.query<{ policy_id: string | null; question_page_id: string | null }>(
			`SELECT policy_id::text, question_page_id::text FROM app_analysis
			WHERE account_id=$1 AND (policy_id IS NOT NULL OR question_page_id IS NOT NULL)
			GROUP BY policy_id, question_page_id ORDER BY max(created_at) DESC LIMIT 20`,
			[account.id]
		);
		const pages = await Promise.all(rows.map(row => (row.question_page_id ? questionPage(db, row.question_page_id) : catalog.page(row.policy_id!))));
		return reply.send(pages.flatMap(page => (page ? [{ title: page.policy.title, policyId: page.policy.id, tags: page.policy.tags }] : [])));
	});

	app.get("/api/following", async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入");
		const { rows } = await db.query<{ policy_key: string }>("SELECT policy_key FROM app_follow WHERE account_id = $1 ORDER BY created_at DESC, policy_key", [account.id]);
		const keys = new Set(rows.map(row => row.policy_key));
		const cards = new Map<string, ApiModels["PolicyCard"]>();
		for (const key of keys) {
			if (!key.startsWith("page-")) continue;
			const page = await questionPage(db, key);
			if (page) cards.set(key, page.policy);
		}
		for await (const { page } of catalog.scan()) {
			if (keys.has(page.policy.id)) cards.set(page.policy.id, page.policy);
		}
		const available = await photos();
		return reply.send(
			rows.flatMap(({ policy_key }) => {
				const card = cards.get(policy_key);
				return card ? [cardWithPhoto(card, available)] : [];
			})
		);
	});

	app.get<{ Params: { id: string } }>("/api/following/:id", async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入");
		const result = await db.query("SELECT 1 FROM app_follow WHERE account_id = $1 AND policy_key = $2", [account.id, request.params.id]);
		return reply.send({ followed: Boolean(result.rowCount) });
	});

	app.put<{ Params: { id: string } }>("/api/following/:id", async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入");
		const { id } = request.params;
		const exists = id.startsWith("page-") ? await questionPage(db, id) : isPolicyId(id) && (await catalog.page(id));
		if (!exists) return problem(reply, 404, "policy_missing", "找不到這項政策");
		await db.query("INSERT INTO app_follow (account_id, policy_key) VALUES ($1, $2) ON CONFLICT DO NOTHING", [account.id, id]);
		return reply.code(204).send();
	});

	app.delete<{ Params: { id: string } }>("/api/following/:id", async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入");
		await db.query("DELETE FROM app_follow WHERE account_id = $1 AND policy_key = $2", [account.id, request.params.id]);
		return reply.code(204).send();
	});
}
