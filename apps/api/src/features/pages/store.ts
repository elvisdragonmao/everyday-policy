import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { readModel, type ApiModels } from "../../validation.js";
import type { Catalog } from "../policies/catalog.js";

import { hasPolicyTopic } from "./topic.js";

type Card = ApiModels["PolicyCard"];
type Page = ApiModels["PolicyPage"];

/** Question pages share the PolicyCard shape with policy pages; their card IDs are "page-<id>". */
export const pagePrefix = "page-";

export function pageKey(id: string) {
	return pagePrefix + id;
}

/** "page-12" or "12" → "12". */
export function pageId(value: string) {
	const id = value.startsWith(pagePrefix) ? value.slice(pagePrefix.length) : value;
	return /^[1-9]\d{0,18}$/.test(id) ? id : undefined;
}

type Row = { id: string; content_json: unknown; question: string; aspect: string | null; intent: string; category: string };

function storedPage(row: Row): Page | undefined {
	const page = readModel("PolicyPage", row.content_json);
	if (!page || page.policy.id !== pageKey(row.id) || !hasPolicyTopic(page.policy.title)) return;
	const cover = page.cover ?? page.policy.cover;
	if (cover && /^\/api\/photo-covers\/(?!commons-)/.test(cover.src)) {
		return { ...page, cover: undefined, policy: { ...page.policy, cover: undefined } };
	}
	return page;
}

export async function questionPage(db: Pool, value: string): Promise<Page | undefined> {
	const id = pageId(value);
	if (!id) return;
	const { rows } = await db.query<Row>("SELECT id::text, content_json, question, aspect, intent, category FROM question_page WHERE id=$1", [id]);
	return rows[0] && storedPage(rows[0]);
}

/** Any page a card can link to: a question page ("page-12") or a policy's own page ("12"). */
export function readPage(db: Pool, catalog: Catalog, id: string): Promise<Page | undefined> {
	return id.startsWith(pagePrefix) ? questionPage(db, id) : catalog.page(id);
}

export type PageMatch = { card: Card; question: string; aspect: string | null };

/** Question pages matching the text (BM25 over title, question, aspect and summary). */
export async function searchQuestionPages(db: Pool, query: string, limit = 6): Promise<PageMatch[]> {
	if (!query.trim()) return [];
	const { rows } = await db.query<Row>(
		`SELECT id::text, content_json, question, aspect, intent, category FROM question_page
		WHERE search_text ||| $1 ORDER BY pdb.score(id) DESC, id DESC LIMIT $2`,
		[query, limit]
	);
	return rows.flatMap(row => {
		const page = storedPage(row);
		return page ? [{ card: page.policy, question: row.question, aspect: row.aspect }] : [];
	});
}

/**
 * Question-page cards for Explore, newest first. A search keeps the pages whose text contains the whole
 * query, as Explore's policy search does (Catalog.list); the looser any-word BM25 match is for analysis.
 */
export async function listQuestionPages(db: Pool, query = "", category = "", limit = 60): Promise<Card[]> {
	const search = query.trim().normalize("NFKC").toLowerCase();
	const { rows } = await db.query<Row>(
		`SELECT id::text, content_json, question, aspect, intent, category FROM question_page
		WHERE ($1 = '' OR strpos(lower(normalize(search_text, NFKC)), $1) > 0) AND ($2 = '' OR category = $2)
		ORDER BY created_at DESC, id DESC LIMIT $3`,
		[search, category, limit]
	);
	return rows.flatMap(row => storedPage(row)?.policy ?? []);
}

export function questionPublicationKey(plan: Pick<ApiModels["PagePlan"], "question" | "aspect" | "intent" | "chartPreference" | "chartOptions">) {
	const normalize = (text: string) =>
		text
			.normalize("NFKC")
			.toLowerCase()
			.replace(/[\s\p{P}]+/gu, "");
	const identity = [normalize(plan.question), normalize(plan.aspect ?? ""), plan.intent];
	if (plan.chartPreference) identity.push(plan.chartPreference);
	const options = plan.chartOptions;
	if (options && (options.varied || options.excluded.length || options.preferred.length > 1)) identity.push(JSON.stringify([options.preferred, [...options.excluded].sort(), options.varied]));
	return "question:" + createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

export async function publishedQuestionId(db: Pool | PoolClient, key: string) {
	const { rows } = await db.query<{ id: string }>("SELECT id::text FROM question_page WHERE publication_key = $1", [key]);
	return rows[0]?.id;
}

export async function withDailyAnalysis<T extends { id: string }>(db: Pool, content: T): Promise<T & { analysisPageId?: string }> {
	const id = await publishedQuestionId(db, "daily:" + content.id);
	return id ? { ...content, analysisPageId: pageKey(id) } : content;
}

export type NewPage = {
	publicationKey?: string;
	title: string;
	question: string;
	aspect?: string;
	intent: "analysis" | "overview";
	category: string;
	policyIds: string[];
	model: string;
	promptVersion: string;
	createdBy: string | null;
	/** Builds the page once its ID is reserved. */
	build: (id: string) => Promise<Page>;
};

/** Reserve the ID first, so the page can carry its own card ID, then store it. */
export async function saveQuestionPage(db: Pool | PoolClient, page: NewPage) {
	const { rows } = await db.query<{ id: string }>("SELECT nextval(pg_get_serial_sequence('question_page', 'id'))::text AS id");
	const id = rows[0]!.id;
	const content = await page.build(id);
	const searchText = [content.policy.title, page.question, page.aspect, page.category, ...content.summary.map(item => item.text)].filter(Boolean).join("\n");
	const inserted = await db.query(
		`INSERT INTO question_page (id, title, question, aspect, intent, category, policy_ids, content_json, search_text, model, prompt_version, created_by, publication_key)
		OVERRIDING SYSTEM VALUE VALUES ($1, $2, $3, $4, $5, $6, $7::bigint[], $8, $9, $10, $11, $12, $13)
		ON CONFLICT (publication_key) DO NOTHING`,
		[
			id,
			content.policy.title,
			page.question,
			page.aspect ?? null,
			page.intent,
			page.category,
			page.policyIds,
			content,
			searchText,
			page.model,
			page.promptVersion,
			page.createdBy,
			page.publicationKey ?? null
		]
	);
	if (inserted.rowCount) return id;
	const existing = await publishedQuestionId(db, page.publicationKey!);
	if (!existing) throw new Error("The existing analysis page could not be loaded");
	return existing;
}
