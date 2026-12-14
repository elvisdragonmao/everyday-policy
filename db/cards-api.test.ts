import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createApp } from "../apps/api/src/app.js";
import { readConfig } from "../apps/api/src/config.js";
import { todaysCard } from "../apps/api/src/features/cards/pipeline.js";
import { modelErrors } from "../apps/api/src/validation.js";

const config = { ...readConfig(), NODE_ENV: "test" as const, DEMO_DATA: false };
const db = new Pool({ host: config.PGHOST, port: config.PGPORT, user: "everyday_policy", database: "everyday_policy", password: config.POSTGRES_PASSWORD });
const unique = randomUUID();
let app: FastifyInstance;
let sourceIds: string[] = [];
let cardIds: string[] = [];

function card(id: string, title: string) {
	const illustration = { key: "shield", label: "盾牌", prompt: "a shield" };
	return {
		schemaVersion: 1,
		id: `card-${id}`,
		asOf: "2026-12-14",
		category: { lifeDomain: "消費購物", crisisType: "A", crisisTypeLabel: "花了錢，卻什麼都沒得到", secondaryTags: [], solutionTypes: ["補救型"] },
		news: { newsId: "1", title: "測試新聞", publisher: "三立新聞網", publishedDate: "2026-12-14", url: "https://www.setn.com/news/1", verifiedFacts: ["健身房停業"], unverifiedClaims: [] },
		front: {
			title,
			scenario: "你預繳的課程費用拿不回來。",
			coreProblem: "預付費用",
			consequences: [],
			adaptationNotice: "根據真實新聞情境改編",
			adaptedDetails: [],
			illustration,
			cta: "翻面，尋找政策解方"
		},
		back: {
			itemName: "消費者的金錢護盾",
			title: "付出去的錢，不一定只能認賠",
			illustration,
			solutions: [
				{
					problem: "課程費怎麼辦？",
					policy: { id: "1", name: "消費爭議申訴與調解", hasPage: false },
					solutionType: "補救型",
					action: "申訴",
					eligibility: "消費者",
					limitations: "需向主管機關確認",
					authority: "消保官",
					sources: [{ id: "law-1", title: "消費者保護法", url: "https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=J0170001", kind: "official" }]
				}
			],
			relatedPolicies: [],
			cta: "查看消費爭議申訴與調解"
		}
	};
}

beforeAll(async () => {
	app = await createApp(config);
	const { rows } = await db.query<{ id: string }>(
		`WITH raw AS (
			INSERT INTO raw_document (url, source_name, content_hash, raw_text) SELECT 'https://test.invalid/' || $1 || i, 'cards-api-test', $1 || i, '測試' FROM generate_series(1, 3) i RETURNING id
		) INSERT INTO source (raw_document_id, is_official, summary) SELECT id, false, '測試新聞' FROM raw RETURNING id::text`,
		[unique]
	);
	sourceIds = rows.map(row => row.id);
	const statuses = ["approved", "approved", "pending_review"];
	for (const [index, sourceId] of sourceIds.entries()) {
		const inserted = await db.query<{ id: string }>("INSERT INTO crisis_card (source_id, status, screening, reviewed_at) VALUES ($1, $2, '{}', now() + make_interval(secs => $3)) RETURNING id::text", [
			sourceId,
			statuses[index],
			index
		]);
		const id = inserted.rows[0]!.id;
		cardIds.push(id);
		await db.query("UPDATE crisis_card SET content_json = $2 WHERE id = $1", [id, card(id, `測試卡片 ${unique} ${index}`)]);
	}
});

afterAll(async () => {
	if (app) await app.close();
	if (sourceIds.length) await db.query("DELETE FROM raw_document WHERE id IN (SELECT raw_document_id FROM source WHERE id = ANY($1::bigint[]))", [sourceIds]);
	if (sourceIds.length) await db.query("DELETE FROM source WHERE id = ANY($1::bigint[])", [sourceIds]);
	await db.end();
});

test("an approved card is served by ID and matches the API schema; one waiting for review is not", async () => {
	const approved = await app.inject({ method: "GET", url: `/api/cards/card-${cardIds[0]}` });
	expect(approved.statusCode).toBe(200);
	expect(modelErrors("CrisisCard", approved.json())).toEqual([]);
	expect((await app.inject({ method: "GET", url: `/api/cards/card-${cardIds[2]}` })).statusCode).toBe(404);
	expect((await app.inject({ method: "GET", url: `/api/cards/${cardIds[0]}` })).statusCode).toBe(404);
	expect((await app.inject({ method: "GET", url: "/api/cards/card-0" })).statusCode).toBe(404);
});

test("本日抽卡 serves an approved card and changes from one day to the next", async () => {
	const today = await app.inject({ method: "GET", url: "/api/cards/today" });
	expect(today.statusCode).toBe(200);
	expect(modelErrors("CrisisCard", today.json())).toEqual([]);
	const day = 86_400_000;
	const picks = await Promise.all([0, 1].map(offset => todaysCard(db, Date.now() + offset * day)));
	expect(picks[0]!.id).not.toBe(picks[1]!.id);
	expect(picks.every(pick => pick!.id !== `card-${cardIds[2]}`)).toBe(true);
});
