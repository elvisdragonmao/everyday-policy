import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { problem, readModel, type ApiModels } from "../../validation.js";
import { currentAccount } from "../accounts/routes.js";
import { demoPages, focusQuestion } from "./demo.js";

type Policy = ApiModels["PolicyCard"];
type Page = ApiModels["PolicyPage"];
const validKey = /^[A-Za-z0-9-]{1,64}$/;
const numericId = /^(?:[1-9]\d{0,17})$/;
const demographic = /健保|退休|長輩|免保費/;
const matches = (value: string, query: string) => value.toLowerCase().includes(query.toLowerCase());
const webUrl = /^https?:\/\//i;

function pageFor(id: string, value: unknown): Page | undefined {
	const page = readModel("PolicyPage", value);
	if (!page || page.policy.id !== id) return;
	if (page.documents.some(doc => !webUrl.test(doc.url))) return;
	if (page.cover && !(webUrl.test(page.cover.src) || /^\/(?![/\\])/.test(page.cover.src))) return;
	if (page.cover?.creditUrl && !webUrl.test(page.cover.creditUrl)) return;
	const sourceIds = new Set(page.documents.map(doc => doc.id));
	const entries = [...page.summary, ...page.background, ...page.backgroundCharts, ...page.schemes, ...page.viewpoints, ...page.viewpointCharts];
	if (entries.some(entry => entry.sourceIds.some(id => !sourceIds.has(id)))) return;
	return page;
}

class PublishedPolicies {
	constructor(
		private db: Pool,
		private demo: boolean
	) {}

	async page(id: string) {
		if (numericId.test(id)) {
			const { rows } = await this.db.query<{ content_json: unknown }>("SELECT content_json FROM generated_page WHERE policy_id = $1 ORDER BY generated_at DESC, id DESC", [id]);
			for (const row of rows) {
				const page = pageFor(id, row.content_json);
				if (page) return page;
			}
		}
		return this.demo ? demoPages.get(id) : undefined;
	}

	async list(query = "", category = "") {
		const { rows } = await this.db.query<{ policy_id: string; content_json: unknown }>(
			`SELECT p.id::text AS policy_id, latest.content_json
			FROM policy p
			JOIN LATERAL (
				SELECT content_json FROM generated_page g
				WHERE g.policy_id = p.id AND g.content_json->>'schemaVersion' = '1'
				ORDER BY g.generated_at DESC, g.id DESC LIMIT 1
			) latest ON true
			WHERE ($1 = '' OR strpos(lower(concat(p.name, ' ', p.short_summary, ' ', array_to_string(p.plain_keywords, ' '), ' ', latest.content_json->'policy'->>'title')), lower($1)) > 0)
			  AND ($2 = '' OR latest.content_json->'policy'->'tags' ? $2)
			ORDER BY p.id DESC LIMIT 100`,
			[query, category]
		);
		const results = rows.flatMap(row => {
			const page = pageFor(row.policy_id, row.content_json);
			return page ? [page.policy] : [];
		});
		if (!this.demo) return results;
		return [
			...results,
			...[...demoPages.values()].map(page => page.policy).filter(card => (!category || card.tags.includes(category)) && (!query || matches([card.title, card.summary, ...card.tags].join(" "), query)))
		];
	}

	async analyze(description: string, answers: string[]): Promise<ApiModels["AnalysisResult"]> {
		// The prototype uses local lookup. A model can later supply the planned query rewrites
		// and calibrated hybrid-search scores without changing this API or publishing pages.
		if (this.demo && demographic.test(description)) {
			if (!answers.length && !/修法進度|目前有哪些健保費補助/.test(description)) {
				return { state: "clarify", question: focusQuestion, policies: [] };
			}
			const ids = ["senior-health", "pension", "care"];
			return {
				state: "results",
				policies: ids.flatMap(id => {
					const page = demoPages.get(id);
					return page ? [page.policy] : [];
				})
			};
		}

		const query = description.normalize("NFKC");
		const exact = await this.list(query);
		if (exact.length) return { state: "results", policies: exact.slice(0, 5) };
		const catalog = await this.list();
		const relevant = catalog.filter(card => query.includes(card.title) || card.tags.some(tag => tag.length >= 2 && query.includes(tag)));
		if (relevant.length > 1 && !answers.length) {
			return {
				state: "clarify",
				question: {
					prompt: "你想了解哪一件事？",
					choices: relevant.slice(0, 4).map(card => ({ id: card.id, label: card.title }))
				},
				policies: []
			};
		}
		const selected = relevant.filter(card => !answers.length || answers.includes(card.id));
		return selected.length ? { state: "results", policies: selected.slice(0, 5) } : { state: "no_match", policies: [] };
	}
}

export function registerPolicyRoutes(app: FastifyInstance, db: Pool, demo: boolean) {
	const published = new PublishedPolicies(db, demo);

	app.get<{ Querystring: { q?: string; category?: string } }>(
		"/api/policies",
		{
			schema: { querystring: { type: "object", properties: { q: { type: "string", maxLength: 200 }, category: { type: "string", maxLength: 80 } } } }
		},
		async request => published.list(request.query.q?.trim(), request.query.category)
	);
	app.get<{ Params: { id: string } }>("/api/policies/:id", async (request, reply) => {
		const page = await published.page(request.params.id);
		if (!page) return problem(reply, 404, "policy_missing", "找不到這項政策");
		return reply.send(page);
	});

	app.post("/api/analysis", { config: { rateLimit: { max: 35, timeWindow: "1 minute" } } }, async (request, reply) => {
		const body = readModel("AnalysisRequest", request.body);
		if (!body?.description.trim()) return problem(reply, 400, "description", "請先輸入內容");
		const result = await published.analyze(body.description.trim(), body.answers ?? []);
		const account = await currentAccount(db, request);
		if (account && !body.answers?.length) {
			await db.query("UPDATE app_account SET analysis_count = analysis_count + 1, voice_count = voice_count + $1 WHERE id = $2", [Number(body.input === "voice"), account.id]);
		}
		return reply.send(result);
	});

	app.get("/api/following", async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入");
		const { rows } = await db.query<{ policy_key: string }>("SELECT policy_key FROM app_follow WHERE account_id = $1 ORDER BY created_at DESC LIMIT 100", [account.id]);
		const pages = await Promise.all(rows.map(row => published.page(row.policy_key)));
		const cards: Policy[] = pages.flatMap(page => (page ? [page.policy] : []));
		return reply.send(cards);
	});

	app.put<{ Params: { id: string } }>("/api/following/:id", async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入");
		const { id } = request.params;
		if (!validKey.test(id) || !(await published.page(id))) return problem(reply, 404, "policy_missing", "找不到這項政策");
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
