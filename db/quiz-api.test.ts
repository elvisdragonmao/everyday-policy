import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createApp } from "../apps/api/src/app.js";
import { readConfig } from "../apps/api/src/config.js";
import { readQuizSettings, selectPolicies, todaysQuestion } from "../apps/api/src/features/quiz/pipeline.js";
import { modelErrors } from "../apps/api/src/validation.js";

const config = { ...readConfig(), NODE_ENV: "test" as const, DEMO_DATA: false };
const db = new Pool({ host: config.PGHOST, port: config.PGPORT, user: "everyday_policy", database: "everyday_policy", password: config.POSTGRES_PASSWORD });
const unique = randomUUID();
let app: FastifyInstance;
let policyIds: string[] = [];
const questionIds: string[] = [];

function question(id: string, policyId: string, scenario: string) {
	const illustration = { key: "phone-message", label: "手機訊息", prompt: "a phone" };
	const source = { id: "law-1", title: "勞動基準法", url: "https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=N0030001", kind: "official" };
	const feedback = (title: string) => ({
		title,
		policyExplanation: "說明",
		everydayRelevance: "生活關聯",
		suggestedActionOrTradeoff: "行動",
		illustration,
		relatedPolicies: [],
		sources: [source]
	});
	return {
		schemaVersion: 1,
		id: `quiz-${id}`,
		asOf: "2026-12-14",
		policy: { id: policyId, name: `測試政策 ${unique}`, hasPage: false },
		category: { lifeDomain: "職場勞動", secondaryDomains: [], questionType: "A", questionTypeLabel: "日常困境型" },
		policyStatus: { status: "現行", note: "現行條文", asOf: "2026-12-14", sources: [source] },
		scenario,
		question: "你會怎麼做？",
		options: [
			{ optionId: "A", text: "馬上回覆", feedback: feedback("雇主不能任意解僱你") },
			{ optionId: "B", text: "隔天再回", feedback: feedback("休息時間不是待命時間") }
		],
		hasCorrectAnswer: false
	};
}

beforeAll(async () => {
	app = await createApp(config);
	const { rows } = await db.query<{ id: string }>("INSERT INTO policy (name, region) SELECT $1 || ' ' || i, '全國' FROM generate_series(1, 4) i RETURNING id::text", [`測試政策 ${unique}`]);
	policyIds = rows.map(row => row.id);
	const statuses = ["approved", "approved", "pending_review"];
	for (const [index, status] of statuses.entries()) {
		const inserted = await db.query<{ id: string }>(
			"INSERT INTO quiz_question (policy_id, status, selection, reviewed_at) VALUES ($1, $2, '{}', now() + make_interval(secs => $3)) RETURNING id::text",
			[policyIds[index], status, index]
		);
		const id = inserted.rows[0]!.id;
		questionIds.push(id);
		await db.query("UPDATE quiz_question SET content_json = $2 WHERE id = $1", [id, question(id, policyIds[index]!, `測試情境 ${unique} ${index}`)]);
	}
});

afterAll(async () => {
	if (app) await app.close();
	if (policyIds.length) await db.query("DELETE FROM policy WHERE id = ANY($1::bigint[])", [policyIds]);
	await db.end();
});

test("an approved question is served by ID and matches the API schema; one waiting for review is not", async () => {
	const approved = await app.inject({ method: "GET", url: `/api/quiz/quiz-${questionIds[0]}` });
	expect(approved.statusCode).toBe(200);
	expect(modelErrors("QuizQuestion", approved.json())).toEqual([]);
	expect((await app.inject({ method: "GET", url: `/api/quiz/quiz-${questionIds[2]}` })).statusCode).toBe(404);
	expect((await app.inject({ method: "GET", url: `/api/quiz/${questionIds[0]}` })).statusCode).toBe(404);
	expect((await app.inject({ method: "GET", url: "/api/quiz/quiz-0" })).statusCode).toBe(404);
});

test("每日一政策 serves an approved question and changes from one day to the next", async () => {
	const today = await app.inject({ method: "GET", url: "/api/quiz/today" });
	expect(today.statusCode).toBe(200);
	expect(modelErrors("QuizQuestion", today.json())).toEqual([]);
	const day = 86_400_000;
	const picks = await Promise.all([0, 1].map(offset => todaysQuestion(db, Date.now() + offset * day)));
	expect(picks[0]!.id).not.toBe(picks[1]!.id);
	expect(picks.every(pick => pick!.id !== `quiz-${questionIds[2]}`)).toBe(true);
});

test("selection takes a chosen policy once: a policy with a question in play is not selected again", async () => {
	const settings = await readQuizSettings();
	const free = policyIds[3]!;
	expect(await selectPolicies(db, settings, { limit: 5, policyIds: [policyIds[0]!, free], dryRun: true })).toEqual([
		expect.objectContaining({ policyId: free, own: 0, ownChars: 0, laws: 0, remedy: false, typeHint: "CD" })
	]);
	expect((await db.query("SELECT 1 FROM quiz_question WHERE policy_id = $1", [free])).rowCount).toBe(0);
	await selectPolicies(db, settings, { limit: 5, policyIds: [free] });
	expect(await selectPolicies(db, settings, { limit: 5, policyIds: [free] })).toEqual([]);
	const { rows } = await db.query<{ status: string }>("SELECT status FROM quiz_question WHERE policy_id = $1", [free]);
	expect(rows).toEqual([{ status: "candidate" }]);
});

test("selection takes a policy with enough official text and skips one with too little, or a name in excludeNames", async () => {
	const settings = await readQuizSettings();
	const url = (name: string) => `https://test.invalid/quiz/${unique}/${name}`;
	const names = { rich: `測試政策 ${unique} 充足`, thin: `測試政策 ${unique} 不足`, excluded: `測試政策 ${unique} 成果` };
	const ids: Record<string, string> = {};
	for (const [key, name] of Object.entries(names)) {
		const policy = await db.query<{ id: string }>("INSERT INTO policy (name, region) VALUES ($1, '全國') RETURNING id::text", [name]);
		ids[key] = policy.rows[0]!.id;
		policyIds.push(ids[key]!);
		const text = "官方說明。".repeat(key === "thin" ? 10 : settings.selection.minOwnChars);
		const raw = await db.query<{ id: string }>("INSERT INTO raw_document (url, source_name, content_hash, raw_text) VALUES ($1, 'test', $2, $3) RETURNING id::text", [
			url(key),
			`${unique}-${key}`,
			text
		]);
		const source = await db.query<{ id: string }>("INSERT INTO source (raw_document_id, is_official, link) VALUES ($1, true, $2) RETURNING id::text", [raw.rows[0]!.id, url(key)]);
		await db.query("INSERT INTO policy_source (policy_id, source_id, found_by) VALUES ($1, $2, 'manual')", [ids[key], source.rows[0]!.id]);
	}
	try {
		const picked = (await selectPolicies(db, settings, { limit: 1000, dryRun: true })).map(item => item.policyId);
		expect(picked).toContain(ids.rich);
		expect(picked).not.toContain(ids.thin);
		expect(picked).not.toContain(ids.excluded);
	} finally {
		await db.query("DELETE FROM source WHERE link LIKE $1", [`${url("")}%`]);
		await db.query("DELETE FROM raw_document WHERE url LIKE $1", [`${url("")}%`]);
	}
});
