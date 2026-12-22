import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createApp } from "../apps/api/src/app.js";
import { readConfig } from "../apps/api/src/config.js";
import { readApiKey } from "../apps/api/src/features/ai/api-keys.js";
import { attachToTurn, readConversation, saveImage, saveTurn, turnKey } from "../apps/api/src/features/pages/conversations.js";

import { importCover } from "../apps/api/src/features/policies/covers.js";

const config = { ...readConfig(), NODE_ENV: "test" as const, DEMO_DATA: false, CODEX_HOME: undefined, ADMIN_MASTER_PASSWORD: "local-web-api-test-password" };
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

test("a stored policy cover is linked in the catalog and served as WebP", async () => {
	const [id, relatedId, noCover] = ids;
	const base64 = "UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAgA0JaQAA3AA/vuUAAA=";
	const metadata = { alt: "測試封面", credit: "測試來源", creditUrl: "https://example.test/cover" };
	const input = Readable.from([Buffer.from(JSON.stringify({ base64, ...metadata }))]);
	await importCover(db, id!, input);
	await db.query("UPDATE generated_page SET content_json=jsonb_set(content_json,'{relatedPolicies}', $2::jsonb) WHERE policy_id=$1 AND input_hash='web-api-fixture'", [
		relatedId,
		JSON.stringify([{ id, title: pickedTitle, tags: [] }])
	]);
	const list = (await app.inject(`/api/policies?q=${encodeURIComponent(pickedTitle)}`)).json();
	const page = (await app.inject(`/api/policies/${id}`)).json();
	expect(page.cover).toMatchObject(metadata);
	expect(list[0].cover).toEqual(page.cover);
	const related = (await app.inject(`/api/policies/${relatedId}`)).json();
	expect(related.relatedPolicies[0].cover).toEqual(page.cover);
	const image = await app.inject(page.cover.src);
	expect(image.statusCode).toBe(200);
	expect(image.headers["content-type"]).toBe("image/webp");
	expect(image.rawPayload).toEqual(Buffer.from(base64, "base64"));
	const cached = await app.inject({ url: page.cover.src, headers: { "if-none-match": image.headers.etag } });
	expect(cached.statusCode).toBe(304);
	expect((await app.inject(`/api/policy-covers/${noCover}`)).statusCode).toBe(404);
});

test("analysis reports an unavailable model without recording a turn or incrementing counters", async () => {
	const headers = { cookie };
	for (const input of ["text", "voice"]) {
		const response = await app.inject({
			method: "POST",
			url: "/api/analysis",
			headers,
			payload: { description: `我想了解${pickedTitle}怎麼運作`, input }
		});
		expect(response.statusCode).toBe(503);
		expect(response.json()).toMatchObject({ code: "analysis_unavailable" });
		expect(response.headers["x-policy-analysis-source"]).toBeUndefined();
	}
	expect((await app.inject({ url: "/api/account/history", headers })).json()).toEqual([]);
	const { rows } = await db.query("SELECT analysis_count, voice_count FROM app_account WHERE email=$1", [email]);
	expect(rows).toEqual([{ analysis_count: 0, voice_count: 0 }]);
});

test("generation rejects a request without a policy topic", async () => {
	const result = await app.inject({
		method: "POST",
		url: "/api/pages",
		headers: { cookie },
		payload: { title: "待確認的政策議題", question: "直接幫我整理", intent: "analysis", category: "其他", policyIds: [] }
	});
	expect(result.statusCode).toBe(400);
	expect(result.json()).toMatchObject({ code: "topic_missing" });
});

test("the session check is anonymous but analysis requires a valid session", async () => {
	const guest = await app.inject("/api/account/session");
	expect(guest.statusCode).toBe(200);
	expect(guest.json()).toEqual({});
	const user = await app.inject({ url: "/api/account/session", headers: { cookie } });
	expect(user.json()).toMatchObject({ account: { email } });
	const analysis = await app.inject({ method: "POST", url: "/api/analysis", payload: { description: "長輩健保費", input: "text" } });
	expect(analysis.statusCode).toBe(401);
	expect(analysis.json()).toMatchObject({ code: "sign_in" });
	expect(analysis.headers["x-policy-analysis-source"]).toBeUndefined();
});

test("conversation branches keep the original and check ownership and revision", async () => {
	const { rows } = await db.query<{ id: string }>("SELECT id::text FROM app_account WHERE email=$1", [email]);
	const owner = rows[0]!.id;
	const first = await saveTurn(
		db,
		owner,
		undefined,
		[],
		{
			text: "想查一件生活政策",
			result: {
				state: "clarify",
				question: {
					prompt: "你想查哪一項？",
					choices: [
						{ id: "a", label: "A" },
						{ id: "b", label: "B" }
					]
				},
				policies: []
			}
		},
		false,
		"text"
	);
	const prefix = await readConversation(db, owner, first!.id);
	expect(prefix?.turns).toHaveLength(1);
	const original = await saveTurn(db, owner, prefix, prefix!.turns, { text: "A", result: { state: "no_match", policies: [] } }, false, "text");
	expect(original).toMatchObject({ id: first!.id, revision: 2 });
	expect(await saveTurn(db, owner, prefix, prefix!.turns, { text: "stale", result: { state: "no_match", policies: [] } }, false, "text")).toBeUndefined();
	const branch = await saveTurn(db, owner, prefix, prefix!.turns, { text: "B", result: { state: "generate", policies: [] } }, true, "text");
	expect(branch!.id).not.toBe(first!.id);
	const savedBranch = await readConversation(db, owner, branch!.id);
	expect(savedBranch?.parent_id).toBe(first!.id);
	expect(await attachToTurn(db, owner, branch!.id, 1, { generatedPageId: "page-42" })).toBe(2);
	const detail = await app.inject({ url: "/api/account/conversations/" + branch!.id, headers: { cookie } });
	expect(detail.json()).toMatchObject({ branched: true, turns: [{ text: "想查一件生活政策" }, { text: "B", generatedPageId: "page-42" }] });
	const detailOriginal = await app.inject({ url: "/api/account/conversations/" + first!.id, headers: { cookie } });
	expect(detailOriginal.json().turns.map((turn: { text: string }) => turn.text)).toEqual(["想查一件生活政策", "A"]);
	expect(await readConversation(db, "0", branch!.id)).toBeUndefined();
	const history = await app.inject({ url: "/api/account/history", headers: { cookie } });
	expect(history.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: first!.id, branched: false }), expect.objectContaining({ id: branch!.id, branched: true })]));
});

test("cards and pages made in the background attach to their own turn after later changes", async () => {
	const { rows } = await db.query<{ id: string }>("SELECT id::text FROM app_account WHERE email=$1", [email]);
	const owner = rows[0]!.id;
	const headers = { cookie };
	const plan = { title: "租金補貼：申請資格", question: "租屋的人可以領多少補貼", intent: "analysis" as const, category: "居住交通", policyIds: [] };
	const first = await saveTurn(db, owner, undefined, [], { text: "房租好貴", result: { state: "generate", policies: [], plan } }, false, "text");
	const opened = await readConversation(db, owner, first!.id);
	await saveTurn(db, owner, opened, opened!.turns, { text: "今天天氣很好", result: { state: "no_match", policies: [] } }, false, "text");
	const digest = { cards: [], documents: [], asOf: "2026-01-01", note: "查不到資料" };
	expect(await attachToTurn(db, owner, first!.id, 5, { digest })).toBeUndefined();
	expect(await attachToTurn(db, owner, first!.id, 0, { digest })).toBe(3);
	expect(await attachToTurn(db, owner, first!.id, 0, { generatedPageId: "page-42" })).toBe(4);
	const saved = (await app.inject({ url: "/api/account/conversations/" + first!.id, headers })).json();
	expect(saved.turns[0]).toMatchObject({ digest, generatedPageId: "page-42" });
	expect(saved.turns[1].digest).toBeUndefined();

	const ask = (payload: object, session: object = headers) =>
		app.inject({ method: "POST", url: "/api/digests", headers: session, payload: { conversationId: first!.id, revision: 4, turn: 0, ...payload } });
	expect((await ask({}, {})).statusCode).toBe(401);
	expect((await ask({ revision: 1 })).json()).toMatchObject({ code: "conversation_changed" });
	expect((await ask({ turn: 1 })).json()).toMatchObject({ code: "turn" });
	expect((await ask({ turn: 9 })).json()).toMatchObject({ code: "turn" });
	expect((await ask({})).json()).toMatchObject({ code: "digest_exists" });
	const page = await app.inject({ method: "POST", url: "/api/pages", headers, payload: { ...plan, conversationId: first!.id, revision: 4, turn: 1 } });
	expect(page.json()).toMatchObject({ code: "plan" });
});

test("follow membership remains available beyond the first hundred rows", async () => {
	await db.query("INSERT INTO app_follow(account_id,policy_key) SELECT a.id, key::text FROM app_account a CROSS JOIN unnest($2::bigint[]) key WHERE a.email=$1", [email, ids]);
	const detail = await app.inject({ url: `/api/following/${ids[0]}`, headers: { cookie } });
	expect(detail.json()).toEqual({ followed: true });
	expect((await app.inject({ url: "/api/following", headers: { cookie } })).json()).toHaveLength(ids.length);
	const removed = await app.inject({ method: "DELETE", url: `/api/following/${ids[0]}`, headers: { cookie } });
	expect(removed.statusCode).toBe(204);
	expect((await app.inject({ url: "/api/read-later", headers: { cookie } })).json()).toHaveLength(ids.length - 1);
	await db.query("DELETE FROM app_follow WHERE account_id=(SELECT id FROM app_account WHERE email=$1)", [email]);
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

test("question-page reactions use the same public API behavior and persist independently", async () => {
	const page = (await app.inject(`/api/policies/${ids[0]}`)).json();
	const {
		rows: [row]
	} = await db.query<{ id: string }>(
		`INSERT INTO question_page (title,question,intent,category,policy_ids,content_json,search_text,model,prompt_version)
		 VALUES ($1,$1,'analysis','居住交通',$2,$3,$1,'test','test') RETURNING id::text`,
		[pickedTitle, [ids[0]], page]
	);
	const id = row!.id;
	try {
		page.policy.id = "page-" + id;
		await db.query("UPDATE question_page SET content_json=$2 WHERE id=$1", [id, page]);
		const headers = { cookie };
		const url = `/api/pages/${id}/reaction`;
		expect((await app.inject({ method: "PUT", url, payload: { reaction: "care" } })).statusCode).toBe(401);
		for (const reaction of ["care", "indifferent", "clear"]) {
			expect((await app.inject({ method: "PUT", url, headers, payload: { reaction } })).statusCode).toBe(204);
			expect((await app.inject({ url, headers })).json()).toEqual(reaction === "clear" ? {} : { reaction });
		}
		expect((await app.inject({ url: `/api/policies/${ids[0]}/reaction`, headers })).json()).toEqual({});
	} finally {
		await db.query("DELETE FROM question_page WHERE id=$1", [id]);
	}
});

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XmeYAAAAASUVORK5CYII=";

test("signed-in image requests need no text but must carry valid image bytes", async () => {
	const image = (base64: string) => app.inject({ method: "POST", url: "/api/analysis", headers: { cookie }, payload: { input: "text", description: "", image: { contentType: "image/png", base64 } } });
	const invalid = await image("bm90IGltYWdl");
	expect(invalid.statusCode).toBe(400);
	expect(invalid.json().code).toBe("image");
	expect((await image(png)).json().code).not.toBe("image_description");
});

test("conversation images are served only to the account that attached them", async () => {
	const { rows } = await db.query<{ id: string }>("SELECT id::text FROM app_account WHERE email=$1", [email]);
	const id = await saveImage(db, rows[0]!.id, { contentType: "image/png", base64: png });
	const url = `/api/account/conversation-images/${id}`;
	const own = await app.inject({ url, headers: { cookie } });
	expect(own.statusCode).toBe(200);
	expect(own.headers["content-type"]).toBe("image/png");
	expect(own.rawPayload.toString("base64")).toBe(png);
	expect((await app.inject({ url })).statusCode).toBe(401);
	expect((await app.inject({ url: `/api/account/conversation-images/${randomUUID()}`, headers: { cookie } })).statusCode).toBe(404);
	expect((await app.inject({ url: "/api/account/conversation-images/not-an-id", headers: { cookie } })).statusCode).toBe(404);
});

test("quiz votes count once per browser, can be changed, and share the question's analysis", async () => {
	const { rows } = await db.query<{ id: string }>("INSERT INTO quiz_question (policy_id,status,selection) VALUES ($1,'approved','{}') RETURNING id::text", [ids[0]]);
	const id = rows[0]!.id;
	const quizId = "quiz-" + id;
	const key = "daily:" + quizId;
	const options = [{ optionId: "A" }, { optionId: "B" }, { optionId: "C" }];
	await db.query("UPDATE quiz_question SET content_json=$2 WHERE id=$1", [id, { id: quizId, options }]);
	const published = await db.query<{ id: string }>(
		`INSERT INTO question_page (title,question,intent,category,policy_ids,content_json,search_text,model,prompt_version,publication_key)
		VALUES ($1,$1,'analysis','居住交通',$2,'{}',$1,'test','test',$3) RETURNING id::text`,
		[pickedTitle, ids.slice(0, 1), key]
	);
	try {
		const questionUrl = "/api/quiz/" + quizId;
		const url = questionUrl + "/vote";
		const initial = await app.inject(url);
		expect(initial.json()).toMatchObject({ total: 0, options: options.map(option => ({ ...option, count: 0 })) });
		const first = initial.cookies[0]!;
		const headers = { cookie: first.name + "=" + first.value };
		expect(first.httpOnly).toBe(true);
		expect((await app.inject({ method: "PUT", url, headers, payload: { optionId: "D" } })).statusCode).toBe(400);
		for (const selected of ["A", "A", "B"]) {
			const vote = await app.inject({ method: "PUT", url, headers, payload: { optionId: selected } });
			expect(vote.statusCode).toBe(200);
			expect(vote.json()).toMatchObject({ total: 1, selected, options: options.map(option => ({ ...option, count: Number(option.optionId === selected) })) });
			expect((await app.inject(questionUrl)).json().analysisPageId).toBe("page-" + published.rows[0]!.id);
		}
		const guest = await app.inject({ method: "PUT", url, payload: { optionId: "C" } });
		expect(guest.json()).toMatchObject({ total: 2, selected: "C" });
		expect((await app.inject({ url, headers })).json()).toMatchObject({ selected: "B", total: 2 });
	} finally {
		await db.query("DELETE FROM question_page WHERE publication_key=$1", [key]);
		await db.query("DELETE FROM quiz_question WHERE id=$1", [id]);
	}
});

test("a disconnected AI provider cannot be selected, tested or asked for models", async () => {
	const unlock = await app.inject({ method: "POST", url: "/api/admin/session", payload: { password: config.ADMIN_MASTER_PASSWORD } });
	expect(unlock.statusCode).toBe(204);
	const session = unlock.cookies[0]!;
	const headers = { cookie: session.name + "=" + session.value };
	const setting = { task: "analysis", provider: "codex", model: "gpt-6-luna", effort: "low" };
	try {
		const before = await app.inject({ url: "/api/admin/models", headers });
		expect((await app.inject({ url: "/api/admin/providers/codex/models", headers })).statusCode).toBe(409);
		expect((await app.inject({ method: "PUT", url: "/api/admin/models", payload: [setting], headers })).statusCode).toBe(409);
		expect((await app.inject({ method: "POST", url: "/api/admin/models/test", payload: setting, headers })).statusCode).toBe(409);
		expect((await app.inject({ url: "/api/admin/models", headers })).json()).toEqual(before.json());
	} finally {
		await app.inject({ method: "DELETE", url: "/api/admin/session", headers });
	}
});

test("admin API key status, model validation and test replies stay separate from CLI authorization and saved settings", async () => {
	const unlock = await app.inject({ method: "POST", url: "/api/admin/session", payload: { password: config.ADMIN_MASTER_PASSWORD } });
	const session = unlock.cookies[0]!;
	const headers = { cookie: session.name + "=" + session.value };
	const request = vi.fn<typeof fetch>();
	vi.stubGlobal("fetch", request);
	const home = await mkdtemp(join(tmpdir(), "ep-admin-home-"));
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	const url = "/api/admin/providers/openai/key";
	const payload = { key: "test-key-for-admin-only" };
	try {
		expect(homedir()).toBe(home);
		const before = await app.inject({ url: "/api/admin/models", headers });
		expect((await app.inject("/api/admin/providers")).statusCode).toBe(401);
		expect((await app.inject({ method: "PUT", url, payload })).statusCode).toBe(401);
		expect((await app.inject({ method: "DELETE", url })).statusCode).toBe(401);
		expect((await app.inject({ method: "PUT", url, headers, payload: { key: "    " } })).statusCode).toBe(400);
		expect((await app.inject({ method: "PUT", url: "/api/admin/providers/claude/key", headers, payload })).statusCode).toBe(400);
		expect(request).not.toHaveBeenCalled();
		const setting = { task: "analysis", provider: "openai", model: "gpt-5.4-mini" };
		request.mockResolvedValueOnce(Response.json({ data: [{ id: setting.model }] }));
		const saved = await app.inject({ method: "PUT", url, headers, payload });
		expect(saved.statusCode).toBe(204);
		expect(saved.body).toBe("");
		expect(await readApiKey("openai")).toBe(payload.key);
		if (process.platform !== "win32") expect((await stat(join(home, ".config", "everyday-policy", "api-keys", "openai"))).mode & 0o777).toBe(0o600);
		request.mockResolvedValueOnce(new Response("rejected-key", { status: 401 }));
		const rejected = await app.inject({ method: "PUT", url, headers, payload: { key: "rejected-key" } });
		expect(rejected.statusCode).toBe(409);
		expect(rejected.body).not.toContain("rejected-key");
		expect(await readApiKey("openai")).toBe(payload.key);
		const providers = await app.inject({ url: "/api/admin/providers", headers });
		expect(providers.json()).toEqual(
			expect.arrayContaining([
				{ provider: "openai", state: "configured" },
				{ provider: "anthropic", state: "unavailable" }
			])
		);
		expect(providers.body).not.toContain("test-key-for-admin-only");
		expect((await app.inject({ url: "/api/admin/providers/anthropic/models", headers })).statusCode).toBe(409);
		expect((await app.inject({ method: "POST", url: "/api/admin/providers/openai/authorize", headers })).statusCode).toBe(404);
		expect((await app.inject({ method: "DELETE", url: "/api/admin/providers/openai/authorize", headers })).statusCode).toBe(404);
		expect(request).toHaveBeenCalledTimes(2);
		for (const invalid of [{ model: "not-a-model" }, { effort: "max" }]) {
			expect((await app.inject({ method: "PUT", url: "/api/admin/models", headers, payload: [{ ...setting, ...invalid }] })).statusCode).toBe(400);
		}
		request.mockResolvedValueOnce(Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: '{"reply":"AI 連線正常"}' }] }] }));
		const testReply = await app.inject({ method: "POST", url: "/api/admin/models/test", headers, payload: setting });
		expect(testReply.json()).toMatchObject({ reply: "AI 連線正常" });
		request.mockResolvedValueOnce(new Response("invalid test-key-for-admin-only", { status: 401 }));
		const failure = await app.inject({ method: "POST", url: "/api/admin/models/test", headers, payload: setting });
		expect(failure.statusCode).toBe(409);
		expect(failure.body).not.toContain("test-key-for-admin-only");
		request.mockResolvedValueOnce(Response.json({ data: [{ id: "gpt-4.1" }] }));
		expect((await app.inject({ method: "PUT", url, headers, payload: { key: "replacement-key" } })).statusCode).toBe(204);
		expect(await readApiKey("openai")).toBe("replacement-key");
		expect((await app.inject({ url: "/api/admin/providers/openai/models", headers })).json()).toMatchObject([{ id: "gpt-4.1" }]);
		expect((await app.inject({ method: "DELETE", url, headers })).statusCode).toBe(204);
		expect(await readApiKey("openai")).toBeUndefined();
		expect((await app.inject({ url: "/api/admin/providers/openai/models", headers })).statusCode).toBe(409);
		expect((await app.inject({ url: "/api/admin/models", headers })).json()).toEqual(before.json());
	} finally {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		await rm(home, { recursive: true, force: true });
		await app.inject({ method: "DELETE", url: "/api/admin/session", headers });
	}
});

test("a topic saved for later follows its turn to the finished page, and both buttons toggle one entry", async () => {
	const { rows } = await db.query<{ id: string }>("SELECT id::text FROM app_account WHERE email=$1", [email]);
	const owner = rows[0]!.id;
	const headers = { cookie };
	const list = async () => (await app.inject({ url: "/api/read-later", headers })).json();
	const put = async (path: string, session: object = headers) => (await app.inject({ method: "PUT", url: path, headers: session })).statusCode;
	const plan = { title: "加班費：計算方式", question: "加班費怎麼算", intent: "analysis" as const, category: "勞動就業", policyIds: [] };
	const saved = await saveTurn(db, owner, undefined, [], { text: "一直加班", result: { state: "generate", policies: [], plan } }, false, "text");
	const key = turnKey(saved!.id, 0);
	expect(await put("/api/read-later/" + key, {})).toBe(401);
	expect(await put("/api/read-later/" + turnKey(saved!.id, 3))).toBe(404);
	expect(await put("/api/read-later/" + turnKey(randomUUID(), 0))).toBe(404);
	expect(await put("/api/read-later/999999999")).toBe(404);
	expect(await put("/api/read-later/" + key)).toBe(204);
	expect(await list()).toEqual([{ key, title: plan.title, state: "unfinished", conversationId: saved!.id }]);
	await attachToTurn(db, owner, saved!.id, 0, { digest: { cards: [], documents: [], asOf: "2026-01-01" } });
	expect(await list()).toMatchObject([{ key, state: "cards" }]);

	const page = ids[0]!;
	await attachToTurn(db, owner, saved!.id, 0, { generatedPageId: page });

	expect(await list()).toMatchObject([{ key: page, state: "ready", policy: { id: page, title: pickedTitle } }]);
	expect(await put("/api/read-later/" + key)).toBe(204);
	expect(await list()).toHaveLength(1);
	expect(await put("/api/following/" + page)).toBe(204);
	expect(await list()).toHaveLength(1);
	const status = async (id: string) => (await app.inject({ url: "/api/following/" + id, headers })).json().followed;
	const remove = async (path: string) => (await app.inject({ method: "DELETE", url: path, headers })).statusCode;
	expect(await status(page)).toBe(true);
	expect(await status(key)).toBe(true);
	expect(await remove("/api/following/" + page)).toBe(204);
	expect(await list()).toEqual([]);
	expect(await put("/api/following/" + page)).toBe(204);
	expect(await remove("/api/read-later/" + key)).toBe(204);
	expect(await status(page)).toBe(false);
	const exact = await saveTurn(db, owner, undefined, [], { text: "找到現有頁面", result: { state: "results", policies: [{ id: page, title: pickedTitle, tags: [] }], plan } }, false, "text");
	expect(await put("/api/following/" + turnKey(exact!.id, 0))).toBe(204);
	expect(await list()).toMatchObject([{ key: page, state: "ready" }]);
	expect(await remove("/api/read-later/" + page)).toBe(204);
	expect(await list()).toEqual([]);
});

test("saving while a page completes preserves one membership and cancellation through either key", async () => {
	const { rows } = await db.query<{ id: string }>("SELECT id FROM app_account WHERE email=$1", [email]);
	const owner = rows[0]!.id;
	const plan = { title: "通勤", question: "通勤方式", category: "居住交通", intent: "analysis" as const, policyIds: [] };
	const saved = await saveTurn(db, owner, undefined, [], { text: "通勤", result: { state: "generate", plan, policies: [] } }, false, "text");
	const key = turnKey(saved!.id, 0);
	const page = ids[0]!;
	const headers = { cookie };
	const [response] = await Promise.all([app.inject({ method: "PUT", url: "/api/read-later/" + key, headers }), attachToTurn(db, owner, saved!.id, 0, { generatedPageId: page })]);
	expect(response.statusCode).toBe(204);
	const entries = async () => (await db.query("SELECT policy_key FROM app_follow WHERE account_id=$1 AND policy_key=ANY($2::text[])", [owner, [page, key]])).rows;
	expect(await entries()).toEqual([{ policy_key: page }]);
	expect((await app.inject({ method: "DELETE", url: "/api/following/" + key, headers })).statusCode).toBe(204);
	expect(await entries()).toEqual([]);
});
