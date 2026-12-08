import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { problem, readModel, type ApiModels } from "../../validation.js";
import { currentAccount } from "../accounts/routes.js";
import { validImage } from "../ai/image.js";
import type { PolicyMatcher } from "../ai/matcher.js";
import { analyze } from "./analysis.js";
import { Catalog, isPolicyId } from "./catalog.js";

export function registerPolicyRoutes(app: FastifyInstance, db: Pool, demo: boolean, matcher?: PolicyMatcher) {
	const catalog = new Catalog(db, demo);

	app.get<{ Querystring: { q?: string; category?: string } }>(
		"/api/policies",
		{ schema: { querystring: { type: "object", properties: { q: { type: "string", maxLength: 200 }, category: { type: "string", maxLength: 80 } } } } },
		async request => catalog.list(request.query.q?.trim(), request.query.category)
	);
	app.get<{ Params: { id: string } }>("/api/policies/:id", async (request, reply) => {
		const page = await catalog.page(request.params.id);
		if (!page) return problem(reply, 404, "policy_missing", "找不到這項政策");
		return reply.send(page);
	});
	app.get<{ Params: { id: string } }>("/api/policy-covers/:id", async (request, reply) => {
		const cover = await catalog.cover(request.params.id);
		if (!cover) return problem(reply, 404, "cover_missing", "找不到政策封面");
		const etag = `"${cover.checksum}"`;
		reply.header("cache-control", "public, max-age=300").header("etag", etag);
		if (request.headers["if-none-match"] === etag) return reply.code(304).send();
		return reply.type("image/webp").send(cover.image);
	});

	app.get<{ Params: { id: string } }>("/api/policies/:id/reaction", async (request, reply) => {
		const { id } = request.params;
		reply.header("cache-control", "private, no-store");
		if (!(await catalog.page(id))) return problem(reply, 404, "policy_missing", "找不到這項政策");
		const account = await currentAccount(db, request);
		if (!account) return reply.send({});
		const { rows } = await db.query<{ reaction: ApiModels["PolicyReaction"] }>("SELECT reaction FROM app_policy_reaction WHERE account_id=$1 AND policy_id=$2", [account.id, id]);
		return reply.send({ reaction: rows[0]?.reaction });
	});

	app.put<{ Params: { id: string } }>("/api/policies/:id/reaction", async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入");
		const { id } = request.params;
		const update = readModel("ReactionUpdate", request.body);
		if (!update) return problem(reply, 400, "reaction", "無法更新回應");
		if (!(await catalog.page(id))) return problem(reply, 404, "policy_missing", "找不到這項政策");
		if (update.reaction === "clear") {
			await db.query("DELETE FROM app_policy_reaction WHERE account_id=$1 AND policy_id=$2", [account.id, id]);
		} else {
			await db.query(
				`INSERT INTO app_policy_reaction (account_id,policy_id,reaction) VALUES ($1,$2,$3)
				ON CONFLICT (account_id,policy_id) DO UPDATE SET reaction=EXCLUDED.reaction`,
				[account.id, id, update.reaction]
			);
		}
		return reply.code(204).send();
	});

	app.post("/api/analysis", { bodyLimit: 2_200_000, config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入再開始分析");
		const body = readModel("AnalysisRequest", request.body);
		if (!body || (!body.description.trim() && !body.image)) return problem(reply, 400, "description", "請先輸入內容");
		if (body.image && !validImage(body.image)) return problem(reply, 400, "image", "請上傳 JPG、PNG 或 WebP 圖片");
		if (body.image && !matcher && !demo && !body.description.trim()) return problem(reply, 400, "image_description", "請用文字或語音補充圖片中想了解的內容");
		if (body.answers?.some(answer => !answer.trim() || answer.length > 160)) return problem(reply, 400, "answer", "聚焦選項有誤");
		let modelUsed = false;
		const controller = new AbortController();
		const abort = () => controller.abort();
		reply.raw.once("close", abort);
		const result = await analyze(
			catalog,
			{ ...body, description: body.description.trim() },
			matcher && {
				match: matcher,
				signal: controller.signal,
				onUsed: () => {
					modelUsed = true;
				},
				onError: () => request.log.warn("Policy model unavailable")
			}
		).finally(() => reply.raw.off("close", abort));
		reply.header("x-policy-analysis-source", modelUsed ? "model" : "catalog");
		const first = result.policies[0];
		const newAnalysis = !body.answers?.length && !body.context?.length;
		await db.query(
			`WITH counters AS (
						UPDATE app_account SET analysis_count=analysis_count+$1, voice_count=voice_count+$2
						WHERE id=$3 RETURNING id
					)
					INSERT INTO app_analysis (account_id,title,input,policy_id)
					SELECT id,$4,$5,$6 FROM counters WHERE $6::bigint IS NOT NULL`,
			[Number(newAnalysis), Number(newAnalysis && body.input === "voice"), account.id, first?.title ?? "", body.input, first?.id ?? null]
		);
		return reply.send(result);
	});

	app.get("/api/account/history", async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入");
		const { rows } = await db.query<{ policy_id: string }>(
			`SELECT policy_id::text FROM app_analysis WHERE account_id=$1 AND policy_id IS NOT NULL
			GROUP BY policy_id ORDER BY max(created_at) DESC LIMIT 20`,
			[account.id]
		);
		const pages = await Promise.all(rows.map(row => catalog.page(row.policy_id)));
		return reply.send(pages.flatMap(page => (page ? [{ title: page.policy.title, policyId: page.policy.id, tags: page.policy.tags }] : [])));
	});

	app.get("/api/following", async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入");
		const { rows } = await db.query<{ policy_key: string }>("SELECT policy_key FROM app_follow WHERE account_id = $1 ORDER BY created_at DESC, policy_key", [account.id]);
		const keys = new Set(rows.map(row => row.policy_key));
		const cards = new Map();
		for await (const { page } of catalog.scan()) {
			if (keys.has(page.policy.id)) cards.set(page.policy.id, page.policy);
		}
		return reply.send(rows.flatMap(row => (cards.has(row.policy_key) ? [cards.get(row.policy_key)] : [])));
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
		if (!isPolicyId(id) || !(await catalog.page(id))) return problem(reply, 404, "policy_missing", "找不到這項政策");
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
