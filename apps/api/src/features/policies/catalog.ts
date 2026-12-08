import type { Pool } from "pg";
import { readModel, type ApiModels } from "../../validation.js";
import { coverLink, coverMetadata, type StoredCover } from "./covers.js";

export type Card = ApiModels["PolicyCard"];
export type Page = ApiModels["PolicyPage"];
export const demoPrefix = "https://example.invalid/everyday-policy-demo/";
const maxId = 9223372036854775807n;

export function isPolicyId(id: string) {
	return /^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= maxId;
}

export function pageFor(id: string, value: unknown): Page | undefined {
	const page = readModel("PolicyPage", value);
	if (!page || page.policy.id !== id) return;
	if (page.documents.some(doc => !isWebUrl(doc.url))) return;
	const covers = [page.cover, page.policy.cover, ...page.relatedPolicies.map(policy => policy.cover)];
	if (covers.some(cover => cover && (!(isWebUrl(cover.src) || /^\/(?![/\\])/.test(cover.src)) || (cover.creditUrl && !isWebUrl(cover.creditUrl))))) return;
	const sourceIds = new Set(page.documents.map(doc => doc.id));
	if (sourceIds.size !== page.documents.length) return;
	const entries = [...page.summary, ...page.background, ...page.backgroundCharts, ...page.schemes, ...page.viewpoints, ...page.viewpointCharts];
	if (entries.some(entry => entry.sourceIds.some(sourceId => !sourceIds.has(sourceId)))) return;
	return page;
}

function isWebUrl(value: string) {
	return /^https?:\/\//i.test(value);
}

function displayPage(page: Page, url: string | null, storedCover: StoredCover | null): Page {
	const cover = storedCover ? coverLink(page.policy.id, storedCover) : (page.cover ?? page.policy.cover);
	const policy = cover ? { ...page.policy, cover } : page.policy;
	if (!url?.startsWith(demoPrefix)) return { ...page, policy, cover };
	return { ...page, policy: { ...policy, example: true }, cover, relatedPolicies: page.relatedPolicies.map(policy => ({ ...policy, example: true })) };
}

const batchSize = 40;
type Version = { page: unknown };
type Row = { id: string; name: string; url: string | null; short_summary: string | null; plain_keywords: string[]; content: Version[]; stored_cover: StoredCover | null };
export type Published = { page: Page; searchText: string; keywords: string[]; demoKey?: string };

export class Catalog {
	constructor(
		private db: Pool,
		private demo: boolean
	) {}

	async page(id: string): Promise<Page | undefined> {
		if (!isPolicyId(id)) return;
		const { rows } = await this.db.query<{ content_json: unknown; url: string | null; stored_cover: StoredCover | null }>(
			`SELECT g.content_json, p.url, ${coverMetadata} AS stored_cover
			FROM generated_page g JOIN policy p ON p.id=g.policy_id
			LEFT JOIN policy_cover cover ON cover.policy_id=p.id
			WHERE g.policy_id=$1 AND ($2 OR COALESCE(p.url,'') NOT LIKE $3)
			ORDER BY generated_at DESC, g.id DESC`,
			[id, this.demo, demoPrefix + "%"]
		);
		for (const row of rows) {
			const page = pageFor(id, row.content_json);
			if (!page) continue;
			const display = displayPage(page, row.url, row.stored_cover);
			const relatedIds = display.relatedPolicies.map(card => card.id).filter(isPolicyId);
			if (!relatedIds.length) return display;
			const { rows: related } = await this.db.query<{ id: string; stored_cover: StoredCover }>(
				`SELECT p.id::text, ${coverMetadata} AS stored_cover
				FROM policy_cover cover JOIN policy p ON p.id=cover.policy_id
				WHERE p.id=ANY($1::bigint[]) AND ($2 OR COALESCE(p.url,'') NOT LIKE $3)
					AND EXISTS (SELECT 1 FROM generated_page g WHERE g.policy_id=p.id)`,
				[relatedIds, this.demo, demoPrefix + "%"]
			);
			const covers = new Map(related.map(({ id, stored_cover }) => [id, coverLink(id, stored_cover)]));
			return { ...display, relatedPolicies: display.relatedPolicies.map(card => (covers.has(card.id) ? { ...card, cover: covers.get(card.id) } : card)) };
		}
	}

	async cover(id: string) {
		if (!isPolicyId(id)) return;
		const { rows } = await this.db.query<{ image: Buffer; checksum: string }>(
			`SELECT cover.image, cover.checksum FROM policy_cover cover JOIN policy p ON p.id=cover.policy_id
			WHERE p.id=$1 AND ($2 OR COALESCE(p.url,'') NOT LIKE $3)
				AND EXISTS (SELECT 1 FROM generated_page g WHERE g.policy_id=p.id)`,
			[id, this.demo, demoPrefix + "%"]
		);
		return rows[0];
	}

	async *scan(): AsyncGenerator<Published> {
		let before: string | undefined;
		while (true) {
			const { rows } = await this.db.query<Row>(
				`SELECT p.id::text AS id, p.name, p.url, p.short_summary, p.plain_keywords, versions.content, ${coverMetadata} AS stored_cover
				FROM policy p JOIN LATERAL (
					SELECT jsonb_agg(jsonb_build_object('page',g.content_json)
						ORDER BY g.generated_at DESC, g.id DESC) AS content
					FROM generated_page g WHERE g.policy_id=p.id AND g.content_json->>'schemaVersion'='1'
				) versions ON versions.content IS NOT NULL
				LEFT JOIN policy_cover cover ON cover.policy_id=p.id
				WHERE ($1::bigint IS NULL OR p.id < $1) AND ($2 OR COALESCE(p.url,'') NOT LIKE $3)
				ORDER BY p.id DESC LIMIT $4`,
				[before ?? null, this.demo, demoPrefix + "%", batchSize]
			);
			for (const row of rows) {
				for (const version of row.content) {
					const page = pageFor(row.id, version.page);
					if (!page) continue;
					yield {
						page: displayPage(page, row.url, row.stored_cover),
						searchText: [row.name, row.short_summary, page.policy.title, page.policy.summary, ...row.plain_keywords, ...page.policy.tags].join(" ").normalize("NFKC").toLowerCase(),
						keywords: row.plain_keywords,
						demoKey: row.url?.startsWith(demoPrefix) ? row.url.slice(demoPrefix.length) : undefined
					};
					break;
				}
			}
			if (rows.length < batchSize) break;
			before = rows.at(-1)?.id;
		}
	}

	async list(query = "", category = "") {
		const search = query.normalize("NFKC").toLowerCase();
		const cards: Card[] = [];
		for await (const entry of this.scan()) {
			if ((!search || entry.searchText.includes(search)) && (!category || entry.page.policy.tags.includes(category))) {
				cards.push(entry.page.policy);
			}
			if (cards.length >= 100) break;
		}
		return cards;
	}

	async matchText(query: string, eligible: string[]) {
		const { rows } = await this.db.query<{ id: string }>(
			`WITH hits AS (
				SELECT owner_type, owner_id, pdb.score(id) AS score FROM chunk
				WHERE text ||| $1 AND owner_type IN ('policy', 'source')
				ORDER BY pdb.score(id) DESC, id LIMIT 100
			), refs AS (
				SELECT owner_id AS policy_id, score FROM hits WHERE owner_type='policy'
				UNION ALL
				SELECT ps.policy_id, h.score FROM hits h JOIN policy_source ps ON ps.source_id=h.owner_id
				WHERE h.owner_type='source' AND ps.found_by IN ('keyword', 'manual')
			)
			SELECT policy_id::text AS id FROM refs WHERE policy_id=ANY($2::bigint[])
			GROUP BY policy_id ORDER BY max(score) DESC, policy_id LIMIT 4`,
			[query, eligible]
		);
		return rows.map(row => row.id);
	}
}
