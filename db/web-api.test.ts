import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createApp } from "../apps/api/src/app.js";
import { readConfig } from "../apps/api/src/config.js";
import { AiService } from "../apps/api/src/features/ai/service.js";

const config = { ...readConfig(), AI_MODE: "mock" as const, NODE_ENV: "test" as const, DEMO_DATA: false };
const db = new Pool({ host: config.PGHOST, port: config.PGPORT, user: "everyday_policy", database: "everyday_policy", password: config.POSTGRES_PASSWORD });
const unique = randomUUID();
const email = `review-${unique}@example.test`;
const pickedTitle = `驗證偏鄉通勤政策 ${unique}`;
let ids: string[] = [];
let cookie: string;
let app: FastifyInstance;

beforeAll(async () => {
	app = await createApp(config);
	const { rows } = await db.query<{ id: string }>("INSERT INTO policy(name,region,plain_keywords) SELECT $1||i,'測試',ARRAY['偏鄉通勤'] FROM generate_series(1,106) i RETURNING id", [
		`驗證資料 ${unique} `
	]);
	ids = rows.map(row => row.id);
	await db.query(
		`INSERT INTO generated_page(policy_id,content_json,input_hash)
		 SELECT id,jsonb_build_object('schemaVersion',1,'policy',jsonb_build_object('id',id::text,'title',CASE WHEN id=$2 THEN $3 ELSE name END,'tags',jsonb_build_array('測試分類')),
		 'asOf','2026-01-01','summary','[]'::jsonb,'background','[]'::jsonb,'backgroundCharts','[]'::jsonb,'schemes','[]'::jsonb,
		 'viewpoints','[]'::jsonb,'viewpointCharts','[]'::jsonb,'documents','[]'::jsonb,'relatedPolicies','[]'::jsonb),'web-api-fixture'
		 FROM policy WHERE id=ANY($1::bigint[])`,
		[ids, ids[0], pickedTitle]
	);
	await db.query("INSERT INTO generated_page (policy_id,content_json,input_hash,generated_at) VALUES($1,'{\"schemaVersion\":1}','bad-newer-page',now()+interval '1 day')", [ids[0]]);
	const registration = await app.inject({ method: "POST", url: "/api/account/register", payload: { email, password: "temporary-test-pass" } });
	expect(registration.statusCode).toBe(200);
	cookie = registration.cookies[0]!.name + "=" + registration.cookies[0]!.value;
});

afterAll(async () => {
	if (app) await app.close();
	await db.query("DELETE FROM app_account WHERE email=$1", [email]);
	if (ids.length) await db.query("DELETE FROM policy WHERE id=ANY($1::bigint[])", [ids]);
	await db.end();
});

test("the newest valid page is used for detail and category filters", async () => {
	const detail = await app.inject(`/api/policies/${ids[0]}`);
	expect(detail.json().policy.title).toBe(pickedTitle);
	const list = await app.inject(`/api/policies?q=${encodeURIComponent(pickedTitle)}&category=${encodeURIComponent("測試分類")}`);
	expect(list.json()).toMatchObject([{ id: ids[0], title: pickedTitle }]);
});

test("analysis can find an older policy and record it in PostgreSQL history", async () => {
	const response = await app.inject({
		method: "POST",
		url: "/api/analysis",
		headers: { cookie },
		payload: { description: `我想了解${pickedTitle}怎麼運作`, input: "text" }
	});
	// The full title is ranked ahead of policies having only the generic tag.
	expect(response.json().question.choices[0].id).toBe(ids[0]);
	const resolved = await app.inject({
		method: "POST",
		url: "/api/analysis",
		headers: { cookie },
		payload: { description: pickedTitle, input: "text", answers: [ids[0]] }
	});
	expect(resolved.json()).toMatchObject({ state: "results", policies: [{ id: ids[0] }] });
	const history = await app.inject({ url: "/api/account/history", headers: { cookie } });
	expect(history.json()).toMatchObject([{ policyId: ids[0], title: pickedTitle }]);
});

test("follow membership remains available beyond the first hundred rows", async () => {
	await db.query("INSERT INTO app_follow(account_id,policy_key) SELECT a.id, key::text FROM app_account a CROSS JOIN unnest($2::bigint[]) key WHERE a.email=$1", [email, ids]);
	const detail = await app.inject({ url: `/api/following/${ids[0]}`, headers: { cookie } });
	expect(detail.json()).toEqual({ followed: true });
	expect((await app.inject({ url: "/api/following", headers: { cookie } })).json()).toHaveLength(ids.length);
	const removed = await app.inject({ method: "DELETE", url: `/api/following/${ids[0]}`, headers: { cookie } });
	expect(removed.statusCode).toBe(204);
});

test("policy reactions persist per account and can be changed or cleared", async () => {
	const url = `/api/policies/${ids[0]}/reaction`;
	const anonymous = await app.inject({ method: "PUT", url, payload: { reaction: "care" } });
	expect(anonymous.statusCode).toBe(401);
	const headers = { cookie };
	for (const reaction of ["care", "indifferent", "clear"]) {
		const saved = await app.inject({ method: "PUT", url, headers, payload: { reaction } });
		expect(saved.statusCode).toBe(204);
		expect((await app.inject({ url, headers })).json()).toEqual(reaction === "clear" ? {} : { reaction });
		expect((await app.inject({ url })).json()).toEqual({});
	}
	const invalid = await app.inject({ method: "PUT", url, headers, payload: { reaction: "invalid" } });
	expect(invalid.statusCode).toBe(400);
});

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XmeYAAAAASUVORK5CYII=";

test("an image-only mock request passes validation, and invalid bytes fail", async () => {
	for (const [base64, expected] of [
		[png, 200],
		["bm90IGltYWdl", 400]
	] as const) {
		const response = await app.inject({ method: "POST", url: "/api/analysis", payload: { input: "text", description: "", image: { contentType: "image/png", base64 } } });
		expect(response.statusCode).toBe(expected);
	}
});

test("the OpenAI provider reserves budget and sends a Responses API request with image input", async () => {
	const query = vi.fn().mockResolvedValue({ rowCount: 1 });
	const upstream = vi.fn().mockResolvedValue(
		Response.json({
			output: [{ content: [{ type: "output_text", text: JSON.stringify({ query: "健保費補助", keywords: ["健保"], clarification: null }) }] }]
		})
	);
	vi.stubGlobal("fetch", upstream);
	try {
		const client = new AiService({ query } as unknown as Pool, { ...config, AI_MODE: "openai", OPENAI_API_KEY: "test-key" });
		expect(await client.rewrite({ description: "", input: "text", image: { contentType: "image/png", base64: png } }, 1, [])).toMatchObject({ query: "健保費補助" });
		expect(query).toHaveBeenCalledOnce();
		const [url, request] = upstream.mock.calls[0]!;
		expect(url).toBe("https://api.openai.com/v1/responses");
		expect(JSON.parse(request.body)).toMatchObject({ store: false, input: [{ content: [{ type: "input_text" }, { type: "input_image" }] }] });
		query.mockResolvedValueOnce({ rowCount: 0 });
		await expect(client.rewrite({ description: "政策", input: "text" }, 1, [])).rejects.toThrow(/budget/);
		expect(upstream).toHaveBeenCalledOnce();
	} finally {
		vi.unstubAllGlobals();
	}
});
