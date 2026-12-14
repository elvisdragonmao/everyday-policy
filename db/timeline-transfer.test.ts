import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, expect, test } from "vitest";
import { readConfig } from "../apps/api/src/config.js";
import { approvedCard, reviewCard } from "../apps/api/src/features/timeline/pipeline.js";
import { importCard } from "../apps/api/src/features/timeline/transfer.js";
import type { ApiModels } from "../apps/api/src/validation.js";

const config = readConfig();
const db = new Pool({ host: config.PGHOST, port: config.PGPORT, user: "everyday_policy", database: "everyday_policy", password: config.POSTGRES_PASSWORD });
const unique = randomUUID();
const policyName = `測試時光機 ${unique}`;
const lawPcode = `T${unique.slice(0, 8)}`;

afterAll(async () => {
	await db.query("DELETE FROM policy WHERE name = $1", [policyName]);
	await db.query("DELETE FROM law WHERE moj_pcode = $1", [lawPcode]);
	await db.end();
});

test("an edited import clears its audit and must be audited again before manual approval", async () => {
	await db.query("INSERT INTO policy (name, region) VALUES ($1, '全國')", [policyName]);
	await db.query("INSERT INTO law (moj_pcode, name) VALUES ($1, '測試法')", [lawPcode]);
	const file = JSON.parse(await readFile(new URL("../apps/api/data/timeline/就業保險失業給付.json", import.meta.url), "utf8"));
	const card: ApiModels["TimelineCard"] = file.card;
	const cite = { id: "law-200", kind: "official" as const, title: "測試法", url: `https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=${lawPcode}` };
	file.status = "pending_review";
	file.policyName = policyName;
	file.lawPcode = lawPcode;
	card.policy.name = policyName;
	card.policy.statusSources = [cite];
	card.relatedPolicies = [];
	for (const part of [card.story.before, card.story.change, card.story.now]) part.sources = [cite];

	const { id } = await importCard(db, file, "test.json");
	expect(id).toBeDefined();
	expect(await approvedCard(db, `timeline-${id}`)).toBeUndefined();
	await db.query("UPDATE timeline_card SET audit_status = 'approved', audit = '{}', audited_at = now() WHERE id = $1", [id]);

	card.home.title += "（新版）";
	expect(await importCard(db, file, "test.json")).toMatchObject({ id, created: false });
	expect((await db.query("SELECT audit_status, audit, audited_at FROM timeline_card WHERE id = $1", [id])).rows).toEqual([{ audit_status: null, audit: null, audited_at: null }]);
	expect(await reviewCard(db, id!, { approve: true })).toBe(false);
	await db.query("UPDATE timeline_card SET audit_status = 'approved' WHERE id = $1", [id]);
	expect(await reviewCard(db, id!, { approve: true })).toBe(true);
	expect((await approvedCard(db, `timeline-${id}`))?.home.title).toBe(card.home.title);
});
