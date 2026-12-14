import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, expect, test } from "vitest";
import { readConfig } from "../apps/api/src/config.js";
import { exportCard, importCard } from "../apps/api/src/features/cards/transfer.js";

import { reviewCard } from "../apps/api/src/features/cards/pipeline.js";

const config = readConfig();
const db = new Pool({ host: config.PGHOST, port: config.PGPORT, user: "everyday_policy", database: "everyday_policy", password: config.POSTGRES_PASSWORD });
const unique = randomUUID();
const policyName = `測試救濟管道 ${unique}`;
const pcode = `T${unique.slice(0, 8)}`;
const officialUrl = `https://test.invalid/official/${unique}`;
const newsUrl = `https://test.invalid/news/${unique}`;

afterAll(async () => {
	await db.query("DELETE FROM source WHERE link = ANY($1) OR raw_document_id IN (SELECT id FROM raw_document WHERE url = ANY($1))", [[newsUrl, officialUrl]]);
	await db.query("DELETE FROM raw_document WHERE url = ANY($1)", [[newsUrl, officialUrl]]);
	await db.query("DELETE FROM policy WHERE name = $1", [policyName]);
	await db.query("DELETE FROM law WHERE moj_pcode = $1", [pcode]);
	await db.end();
});

/** A policy, a law and an official source as another database would hold them, with fresh IDs. */
async function references() {
	const policy = await db.query<{ id: string }>("INSERT INTO policy (name, region) VALUES ($1, '全國') RETURNING id::text", [policyName]);
	const law = await db.query<{ id: string }>("INSERT INTO law (moj_pcode, name) VALUES ($1, '測試法') RETURNING id::text", [pcode]);
	const raw = await db.query<{ id: string }>("INSERT INTO raw_document (url, source_name, content_hash) VALUES ($1, 'test', $2) RETURNING id::text", [officialUrl, unique]);
	const source = await db.query<{ id: string }>("INSERT INTO source (raw_document_id, is_official, link) VALUES ($1, true, $2) RETURNING id::text", [raw.rows[0]!.id, officialUrl]);
	return { policyId: policy.rows[0]!.id, lawId: `law-${law.rows[0]!.id}`, sourceId: source.rows[0]!.id };
}

async function removeReferences() {
	await db.query("DELETE FROM source WHERE link = $1", [officialUrl]);
	await db.query("DELETE FROM raw_document WHERE url = $1", [officialUrl]);
	await db.query("DELETE FROM policy WHERE name = $1", [policyName]);
	await db.query("DELETE FROM law WHERE moj_pcode = $1", [pcode]);
}

function card(ids: Awaited<ReturnType<typeof references>>) {
	const illustration = { key: "shield", label: "盾牌", prompt: "a shield" };
	const policy = { id: ids.policyId, name: policyName, hasPage: false };
	return {
		schemaVersion: 1,
		id: "card-0",
		asOf: "2026-12-14",
		category: { lifeDomain: "消費購物", crisisType: "A", crisisTypeLabel: "花了錢，卻什麼都沒得到", secondaryTags: [], solutionTypes: ["補救型"] },
		news: { newsId: unique, title: "測試新聞", publisher: "測試報", publishedDate: "2026-12-14", url: newsUrl, verifiedFacts: [], unverifiedClaims: [] },
		front: {
			title: "測試卡片標題十個字",
			scenario: "你遇到了測試。",
			coreProblem: "測試",
			consequences: [],
			adaptationNotice: "根據真實新聞情境改編",
			adaptedDetails: [],
			illustration,
			cta: "翻面，尋找政策解方"
		},
		back: {
			itemName: "測試道具",
			title: "測試解方",
			illustration,
			solutions: [
				{
					problem: "怎麼辦？",
					policy,
					solutionType: "補救型",
					action: "申訴",
					eligibility: "消費者",
					limitations: "需確認",
					authority: "主管機關",
					sources: [
						{ id: ids.lawId, title: "測試法", url: `https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=${pcode}`, kind: "official" },
						{ id: ids.sourceId, title: "官方說明", url: officialUrl, kind: "official" }
					]
				}
			],
			relatedPolicies: [],
			cta: "查看測試救濟管道"
		}
	};
}

test("a card file goes into another database with its IDs matched by name, pcode and URL", async () => {
	const original = await references();
	const raw = await db.query<{ id: string }>("INSERT INTO raw_document (url, source_name, content_hash, raw_text) VALUES ($1, 'test-news', $2, '新聞全文') RETURNING id::text", [
		newsUrl,
		`news-${unique}`
	]);
	const news = await db.query<{ id: string }>(
		"INSERT INTO source (raw_document_id, is_official, link, publisher, published_at, summary, external_id) VALUES ($1, false, $2, '測試報', '2026-12-14', '測試新聞', $3) RETURNING id::text",
		[raw.rows[0]!.id, newsUrl, unique]
	);
	const inserted = await db.query<{ id: string }>("INSERT INTO crisis_card (source_id, status, screening, content_json) VALUES ($1, 'pending_review', '{}', $2) RETURNING id::text", [
		news.rows[0]!.id,
		card(original)
	]);
	const file = await exportCard(db, inserted.rows[0]!.id);
	expect(JSON.stringify(file)).not.toContain("新聞全文");

	// "Another database": the story was never crawled, and the policy, law and source have other IDs.
	await db.query("DELETE FROM source WHERE id = $1", [news.rows[0]!.id]);
	await db.query("DELETE FROM raw_document WHERE id = $1", [raw.rows[0]!.id]);
	await removeReferences();
	const elsewhere = await references();

	const result = await importCard(db, JSON.parse(JSON.stringify(file)), "test.json");
	expect(result).toMatchObject({ created: true });
	const { rows } = await db.query<{ content: ReturnType<typeof card>; policyIds: string[]; citedIds: string[]; text: string | null }>(
		`SELECT c.content_json AS content, c.policy_ids::text[] AS "policyIds", c.cited_ids AS "citedIds", r.raw_text AS text
		FROM crisis_card c JOIN source s ON s.id = c.source_id JOIN raw_document r ON r.id = s.raw_document_id WHERE c.id = $1`,
		[result.id]
	);
	const imported = rows[0]!;
	expect(imported.content.id).toBe(`card-${result.id}`);
	expect(imported.content.back.solutions[0]!.policy.id).toBe(elsewhere.policyId);
	expect(imported.content.back.solutions[0]!.sources.map(source => source.id)).toEqual([elsewhere.lawId, elsewhere.sourceId]);
	expect(imported.policyIds).toEqual([elsewhere.policyId]);
	expect(imported.citedIds).toEqual([elsewhere.lawId, elsewhere.sourceId]);
	expect(imported.text).toBeNull(); // a stub story: no copyrighted text

	await db.query("UPDATE crisis_card SET audit_status = 'approved', audit = '{}', audit_model = 'test', audit_prompt = 'test', audited_at = now() WHERE id = $1", [result.id]);
	expect(await importCard(db, file, "test.json")).toMatchObject({ id: result.id, created: false });
	expect((await db.query("SELECT audit_status FROM crisis_card WHERE id = $1", [result.id])).rows).toEqual([{ audit_status: "approved" }]);

	const updated = file.card as ReturnType<typeof card>;
	updated.front.title += "（新版）";
	expect(await importCard(db, file, "test.json")).toMatchObject({ id: result.id, created: false });
	const audit = await db.query("SELECT audit_status, audit, audit_model, audit_prompt, audited_at FROM crisis_card WHERE id = $1", [result.id]);
	expect(audit.rows).toEqual([{ audit_status: null, audit: null, audit_model: null, audit_prompt: null, audited_at: null }]);
	expect(await reviewCard(db, result.id!, { approve: true })).toBe(false);
	await db.query("UPDATE crisis_card SET audit_status = 'revision_required' WHERE id = $1", [result.id]);
	expect(await reviewCard(db, result.id!, { approve: true })).toBe(false);
	await db.query("UPDATE crisis_card SET audit_status = 'pending_review' WHERE id = $1", [result.id]);
	expect(await reviewCard(db, result.id!, { approve: true })).toBe(true);

	// A database without the policy refuses the card and writes nothing.
	await removeReferences();
	const refused = await importCard(db, JSON.parse(JSON.stringify(file)), "test.json");
	expect(refused.missing).toEqual([`政策「${policyName}」`, `來源「測試法」(https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=${pcode})`, `來源「官方說明」(${officialUrl})`]);
});
