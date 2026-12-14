import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, expect, test } from "vitest";
import { readConfig } from "../apps/api/src/config.js";
import { exportQuestion, importQuestion } from "../apps/api/src/features/quiz/transfer.js";

import { reviewQuestion } from "../apps/api/src/features/quiz/pipeline.js";

const config = readConfig();
const db = new Pool({ host: config.PGHOST, port: config.PGPORT, user: "everyday_policy", database: "everyday_policy", password: config.POSTGRES_PASSWORD });
const unique = randomUUID();
const policyName = `測試政策 ${unique}`;
const relatedName = `測試相關政策 ${unique}`;
const pcode = `T${unique.slice(0, 8)}`;
const officialUrl = `https://test.invalid/official/${unique}`;

afterAll(async () => {
	await removeReferences();
	await db.end();
});

/** Two policies, a law and an official source as another database would hold them, with fresh IDs. */
async function references() {
	const policy = await db.query<{ id: string }>("INSERT INTO policy (name, region) VALUES ($1, '全國') RETURNING id::text", [policyName]);
	const related = await db.query<{ id: string }>("INSERT INTO policy (name, region) VALUES ($1, '全國') RETURNING id::text", [relatedName]);
	const law = await db.query<{ id: string }>("INSERT INTO law (moj_pcode, name) VALUES ($1, '測試法') RETURNING id::text", [pcode]);
	const raw = await db.query<{ id: string }>("INSERT INTO raw_document (url, source_name, content_hash) VALUES ($1, 'test', $2) RETURNING id::text", [officialUrl, unique]);
	const source = await db.query<{ id: string }>("INSERT INTO source (raw_document_id, is_official, link) VALUES ($1, true, $2) RETURNING id::text", [raw.rows[0]!.id, officialUrl]);
	return { policyId: policy.rows[0]!.id, relatedId: related.rows[0]!.id, lawId: `law-${law.rows[0]!.id}`, sourceId: source.rows[0]!.id };
}

async function removeReferences() {
	await db.query("DELETE FROM source WHERE link = $1", [officialUrl]);
	await db.query("DELETE FROM raw_document WHERE url = $1", [officialUrl]);
	await db.query("DELETE FROM policy WHERE name = ANY($1)", [[policyName, relatedName]]);
	await db.query("DELETE FROM law WHERE moj_pcode = $1", [pcode]);
}

function question(ids: Awaited<ReturnType<typeof references>>) {
	const illustration = { key: "phone-message", label: "手機訊息", prompt: "a phone" };
	const law = { id: ids.lawId, title: "測試法", url: `https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=${pcode}`, kind: "official" };
	const official = { id: ids.sourceId, title: "官方說明", url: officialUrl, kind: "official" };
	const feedback = (title: string, sources: object[]) => ({
		title,
		policyExplanation: "說明",
		everydayRelevance: "生活關聯",
		suggestedActionOrTradeoff: "行動",
		illustration,
		relatedPolicies: [{ id: ids.relatedId, name: relatedName, hasPage: false }],
		sources
	});
	return {
		schemaVersion: 1,
		id: "quiz-0",
		asOf: "2026-12-14",
		policy: { id: ids.policyId, name: policyName, hasPage: false },
		category: { lifeDomain: "消費購物", secondaryDomains: [], questionType: "B", questionTypeLabel: "權益認知型" },
		policyStatus: { status: "現行", note: "現行條文", asOf: "2026-12-14", sources: [law] },
		scenario: "你在網路上買了一件外套，拆封試穿後發現不合身。",
		question: "還能退貨嗎？",
		options: [
			{ optionId: "A", text: "可以", feedback: feedback("網購七天內可以解除契約", [law]) },
			{ optionId: "B", text: "不行", feedback: feedback("拆封不等於不能退", [law, official]) }
		],
		hasCorrectAnswer: true,
		correctOptionId: "A"
	};
}

test("a question file goes into another database with its IDs matched by name, pcode and URL", async () => {
	const original = await references();
	const inserted = await db.query<{ id: string }>(
		"INSERT INTO quiz_question (policy_id, status, selection, content_json) VALUES ($1, 'pending_review', '{\"typeHint\":\"AB\"}', $2) RETURNING id::text",
		[original.policyId, question(original)]
	);
	const file = await exportQuestion(db, inserted.rows[0]!.id);
	expect(file.policyName).toBe(policyName);

	// "Another database": the policies, law and source have other IDs.
	await removeReferences();
	const elsewhere = await references();

	const result = await importQuestion(db, JSON.parse(JSON.stringify(file)), "test.json");
	expect(result).toMatchObject({ created: true });
	const { rows } = await db.query<{ content: ReturnType<typeof question>; policyId: string; policyIds: string[]; citedIds: string[]; type: string; status: string }>(
		`SELECT content_json AS content, policy_id::text AS "policyId", policy_ids::text[] AS "policyIds", cited_ids AS "citedIds",
			question_type AS type, policy_status AS status FROM quiz_question WHERE id = $1`,
		[result.id]
	);
	const imported = rows[0]!;
	expect(imported.content.id).toBe(`quiz-${result.id}`);
	expect(imported.policyId).toBe(elsewhere.policyId);
	expect(imported.content.options[0]!.feedback.relatedPolicies[0]!.id).toBe(elsewhere.relatedId);
	expect(imported.content.options[1]!.feedback.sources.map(source => source.id)).toEqual([elsewhere.lawId, elsewhere.sourceId]);
	expect(imported.content.policyStatus.sources[0]!.id).toBe(elsewhere.lawId);
	expect(imported.policyIds).toEqual([elsewhere.policyId, elsewhere.relatedId]);
	expect(imported.citedIds).toEqual([elsewhere.lawId, elsewhere.sourceId]);
	expect([imported.type, imported.status]).toEqual(["B", "現行"]);

	await db.query("UPDATE quiz_question SET audit_status = 'approved', audit = '{}', audit_model = 'test', audit_prompt = 'test', audited_at = now() WHERE id = $1", [result.id]);
	expect(await importQuestion(db, file, "test.json")).toMatchObject({ id: result.id, created: false });
	expect((await db.query("SELECT audit_status FROM quiz_question WHERE id = $1", [result.id])).rows).toEqual([{ audit_status: "approved" }]);

	const updated = file.question as ReturnType<typeof question>;
	updated.scenario += "（新版）";
	expect(await importQuestion(db, file, "test.json")).toMatchObject({ id: result.id, created: false });
	const audit = await db.query("SELECT audit_status, audit, audit_model, audit_prompt, audited_at FROM quiz_question WHERE id = $1", [result.id]);
	expect(audit.rows).toEqual([{ audit_status: null, audit: null, audit_model: null, audit_prompt: null, audited_at: null }]);
	expect(await reviewQuestion(db, result.id!, { approve: true })).toBe(false);
	await db.query("UPDATE quiz_question SET audit_status = 'revision_required' WHERE id = $1", [result.id]);
	expect(await reviewQuestion(db, result.id!, { approve: true })).toBe(false);
	await db.query("UPDATE quiz_question SET audit_status = 'pending_review' WHERE id = $1", [result.id]);
	expect(await reviewQuestion(db, result.id!, { approve: true })).toBe(true);

	// A database without the policies refuses the question and writes nothing.
	await removeReferences();
	const refused = await importQuestion(db, JSON.parse(JSON.stringify(file)), "test.json");
	expect(refused.missing).toEqual([
		`政策「${policyName}」`,
		`政策「${relatedName}」`,
		`來源「測試法」(https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=${pcode})`,
		`來源「官方說明」(${officialUrl})`
	]);
});
