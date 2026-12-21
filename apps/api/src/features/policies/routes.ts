import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { observeTask, progress } from "../../diagnostics.js";
import { markFailure } from "../../telemetry.js";
import { problem, readModel, type ApiModels } from "../../validation.js";
import { currentAccount } from "../accounts/routes.js";
import { validImage } from "../ai/image.js";
import { NativeRunError } from "../ai/native.js";
import { analysisContext, readConversation, saveTurn } from "../pages/conversations.js";
import { focusPage, followUp } from "../pages/follow-up.js";
import { registerReactions } from "../pages/reactions.js";
import { analyzeScope } from "../pages/scope.js";
import { listQuestionPages, questionPage, readPage } from "../pages/store.js";
import { isGenerationCommand } from "../pages/topic.js";
import { digestJobs, pageJobs } from "../pages/turn-jobs.js";
import { Catalog, isPolicyId } from "./catalog.js";
import { cardWithPhoto, pageWithPhoto } from "./photo-covers.js";

/** Tests can disable model execution without invoking an external provider. */
export function registerPolicyRoutes(app: FastifyInstance, db: Pool, demo: boolean, model = true) {
	const catalog = new Catalog(db, demo);

	app.get<{ Querystring: { q?: string; category?: string } }>(
		"/api/policies",
		{ schema: { querystring: { type: "object", properties: { q: { type: "string", maxLength: 200 }, category: { type: "string", maxLength: 80 } } } } },
		async request => {
			const query = request.query.q?.trim() ?? "";
			const category = request.query.category ?? "";
			const [pages, policies] = await Promise.all([listQuestionPages(db, query, category), catalog.list(query, category)]);
			return [...pages, ...policies].slice(0, 100).map(cardWithPhoto);
		}
	);
	app.get<{ Params: { id: string } }>("/api/policies/:id", async (request, reply) => {
		const page = await catalog.page(request.params.id);
		if (!page) return problem(reply, 404, "policy_missing", "找不到這項政策");
		return reply.send(pageWithPhoto(page));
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
		const previous = body.conversationId ? await readConversation(db, account.id, body.conversationId) : undefined;
		if (body.conversationId && !previous) return problem(reply, 404, "conversation_missing", "找不到這段對話");
		if (previous && body.revision !== previous.revision) return problem(reply, 409, "conversation_changed", "對話已更新，請重新開啟再試");
		const prefix = previous?.turns.slice(0, body.forkAt) ?? [];
		if (body.forkAt && (!previous || body.forkAt >= previous.turns.length || !prefix.at(-1)?.result.question?.choices.some(choice => body.answers?.includes(choice.id)))) {
			return problem(reply, 400, "branch_invalid", "請從原對話的追問選項開啟分支");
		}
		if (prefix.length >= 100) return problem(reply, 409, "conversation_full", "這段對話已達上限，請開始新的對話");
		const input = { ...body, description: body.description.trim(), context: previous ? analysisContext(prefix) : body.context };
		const controller = new AbortController();
		const abort = () => controller.abort();
		reply.raw.once("close", abort);
		try {
			const completed = await observeTask("analysis", controller.signal, async () => {
				let result: ApiModels["AnalysisResult"];
				let standalone: string | undefined;
				// After a completed answer, a message may be about the page just read, or lean on what was said before.
				const last = prefix.at(-1)?.result.state;
				const continues = last && last !== "clarify" && !body.answers?.length && !isGenerationCommand(input.description);
				const focus = continues ? focusPage(prefix, body.focusPageId) : undefined;
				const next = continues
					? await followUp(db, { message: input.description, history: input.context ?? [], page: focus ? await readPage(db, catalog, focus) : undefined, image: body.image }, controller.signal)
					: undefined;
				if (next && "answer" in next) {
					result = { state: "answer", policies: [], answer: next.answer };
				} else {
					if (next && next.standalone !== input.description) standalone = next.standalone;
					result = await analyzeScope(db, catalog, { ...input, description: standalone ?? input.description }, controller.signal);
				}
				progress("saving");
				const enriched = { ...result, policies: result.policies.map(cardWithPhoto) };
				const saved = await saveTurn(db, account.id, previous, prefix, { text: input.description, ...(standalone ? { standalone } : {}), result: enriched }, Boolean(body.forkAt), body.input);
				if (!saved) return;
				return { ...enriched, conversationId: saved.id, revision: saved.revision };
			});
			if (!completed) return problem(reply, 409, "conversation_changed", "對話已更新，請重新開啟再試");
			reply.header("x-policy-analysis-source", "model");
			return reply.send(completed);
		} catch (error) {
			const reason = error instanceof NativeRunError ? error.reason : "analysis_unavailable";
			const disconnected = reason === "not_signed_in" || reason === "api_key";
			const errorId = markFailure(reply, reason, "scope", error);
			return reply.code(503).send({ code: "analysis_unavailable", errorId, message: disconnected ? "AI 分析尚未連線，請通知管理員檢查模型授權。" : "AI 分析服務暫時無法使用，請稍後再試。" });
		} finally {
			reply.raw.off("close", abort);
		}
	});

	type Legacy = { id: string; title: string; policy_id: string | null; question_page_id: string | null };
	const legacyCard = async (row: Legacy) => {
		const page = row.question_page_id ? await questionPage(db, row.question_page_id) : row.policy_id ? await catalog.page(row.policy_id) : undefined;
		return page?.policy;
	};
	app.get("/api/account/history", async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入");
		const { rows } = await db.query<Legacy & { branched: boolean; legacy: boolean }>(
			`SELECT id, title, policy_id, question_page_id, branched, legacy FROM (
				SELECT id::text, title, NULL::text AS policy_id, NULL::text AS question_page_id, parent_id IS NOT NULL AS branched, false AS legacy, updated_at AS at
				FROM app_conversation WHERE account_id=$1
				UNION ALL
				SELECT 'archive-' || id, title, policy_id::text, question_page_id::text, false, true, created_at
				FROM (
					SELECT DISTINCT ON (policy_id, question_page_id) id, title, policy_id, question_page_id, created_at
					FROM app_analysis WHERE account_id=$1 AND (policy_id IS NOT NULL OR question_page_id IS NOT NULL)
					ORDER BY policy_id, question_page_id, created_at DESC, id DESC
				) previous
			) history ORDER BY at DESC, id DESC LIMIT 20`,
			[account.id]
		);
		return reply.send(rows.map(row => ({ id: row.id, title: row.title || "過去的政策分析", branched: row.branched, legacy: row.legacy, tags: [] })));
	});

	app.get<{ Params: { id: string } }>("/api/account/conversations/:id", async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入");
		const { id } = request.params;
		if (/^archive-[1-9]\d{0,17}$/.test(id)) {
			const { rows } = await db.query<Legacy>("SELECT id::text, title, policy_id::text, question_page_id::text FROM app_analysis WHERE id=$1 AND account_id=$2", [id.slice(8), account.id]);
			const row = rows[0];
			const card = row && (await legacyCard(row));
			if (row && card) return reply.send({ id, title: row.title || card.title, turns: [], legacyResult: card });
		} else {
			// Looked up before the conversation is read: work finished in between are then in what is read.
			const digestTurn = digestJobs.turnOf(account.id, id);
			const pageTurn = pageJobs.turnOf(account.id, id);
			const saved = await readConversation(db, account.id, id);
			if (saved)
				return reply.send({
					id,
					title: saved.title,
					turns: saved.turns,
					revision: saved.revision,
					branched: Boolean(saved.parent_id),
					...(digestTurn === undefined ? {} : { digestTurn }),
					...(pageTurn === undefined ? {} : { pageTurn })
				});
		}
		return problem(reply, 404, "conversation_missing", "找不到這段對話");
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
		return reply.send(
			rows.flatMap(({ policy_key }) => {
				const card = cards.get(policy_key);
				return card ? [cardWithPhoto(card)] : [];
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
		// Following is for a topic already read, so it leaves 稍後探索.
		await db.query("DELETE FROM app_read_later WHERE account_id = $1 AND item_key = $2", [account.id, id]);
		return reply.code(204).send();
	});

	app.delete<{ Params: { id: string } }>("/api/following/:id", async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入");
		await db.query("DELETE FROM app_follow WHERE account_id = $1 AND policy_key = $2", [account.id, request.params.id]);
		return reply.code(204).send();
	});
}
