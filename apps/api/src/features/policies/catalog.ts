import type { Pool } from "pg";
import { readModel, type ApiModels } from "../../validation.js";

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
	if (page.cover && !(isWebUrl(page.cover.src) || /^\/(?![/\\])/.test(page.cover.src))) return;
	if (page.cover?.creditUrl && !isWebUrl(page.cover.creditUrl)) return;
	const sourceIds = new Set(page.documents.map(doc => doc.id));
	if (sourceIds.size !== page.documents.length) return;
	const entries = [...page.summary, ...page.background, ...page.backgroundCharts, ...page.schemes, ...page.viewpoints, ...page.viewpointCharts];
	if (entries.some(entry => entry.sourceIds.some(sourceId => !sourceIds.has(sourceId)))) return;
	return page;
}

function isWebUrl(value: string) {
	return /^https?:\/\//i.test(value);
}

const batchSize = 40;
type Version = { id: string; page: unknown; hasEmbedding: boolean };
type Row = { id: string; name: string; url: string | null; short_summary: string | null; plain_keywords: string[]; content: Version[] };
export type Published = { page: Page; searchText: string; keywords: string[]; demoKey?: string; snapshotId: string; hasEmbedding: boolean };

export class Catalog {
	constructor(
		private db: Pool,
		private demo: boolean
	) {}

	async page(id: string): Promise<Page | undefined> {
		if (!isPolicyId(id)) return;
		const { rows } = await this.db.query<{ content_json: unknown }>(
			`SELECT g.content_json FROM generated_page g JOIN policy p ON p.id=g.policy_id
			WHERE policy_id=$1 AND ($2 OR COALESCE(p.url,'') NOT LIKE $3)
			ORDER BY generated_at DESC, g.id DESC`,
			[id, this.demo, demoPrefix + "%"]
		);
		for (const row of rows) {
			const page = pageFor(id, row.content_json);
			if (page) return page;
		}
	}

	async *scan(): AsyncGenerator<Published> {
		let before: string | undefined;
		while (true) {
			const { rows } = await this.db.query<Row>(
				`SELECT p.id::text AS id, p.name, p.url, p.short_summary, p.plain_keywords, versions.content
				FROM policy p JOIN LATERAL (
					SELECT jsonb_agg(jsonb_build_object('id',g.id::text,'page',g.content_json,'hasEmbedding',g.search_embedding IS NOT NULL)
						ORDER BY g.generated_at DESC, g.id DESC) AS content
					FROM generated_page g WHERE g.policy_id=p.id AND g.content_json->>'schemaVersion'='1'
				) versions ON versions.content IS NOT NULL
				WHERE ($1::bigint IS NULL OR p.id < $1) AND ($2 OR COALESCE(p.url,'') NOT LIKE $3)
				ORDER BY p.id DESC LIMIT $4`,
				[before ?? null, this.demo, demoPrefix + "%", batchSize]
			);
			for (const row of rows) {
				for (const version of row.content) {
					const page = pageFor(row.id, version.page);
					if (!page) continue;
					yield {
						page,
						searchText: [row.name, row.short_summary, page.policy.title, page.policy.summary, ...row.plain_keywords, ...page.policy.tags].join(" ").normalize("NFKC").toLowerCase(),
						keywords: row.plain_keywords,
						demoKey: row.url?.startsWith(demoPrefix) ? row.url.slice(demoPrefix.length) : undefined,
						snapshotId: version.id,
						hasEmbedding: version.hasEmbedding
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

	async rank(keywords: string[], eligible: string[], snapshots: string[], vector?: number[]) {
		if (!eligible.length || (!keywords.length && !vector)) return new Map<string, number>();
		const [lexical, semantic] = await Promise.all([
			keywords.length
				? this.db.query<{ id: string }>(
						`WITH hits AS (
					SELECT owner_type, owner_id, pdb.score(id) AS score FROM chunk WHERE text ||| $1
					ORDER BY pdb.score(id) DESC, id LIMIT 100
				), refs AS (
					SELECT owner_id AS policy_id, score FROM hits WHERE owner_type='policy'
					UNION ALL
					SELECT ps.policy_id, h.score FROM hits h JOIN policy_source ps ON ps.source_id=h.owner_id
					WHERE h.owner_type='source' AND ps.found_by IN ('keyword', 'manual')
				)
				SELECT policy_id::text AS id FROM refs WHERE policy_id=ANY($2::bigint[])
				GROUP BY policy_id ORDER BY max(score) DESC, policy_id LIMIT 30`,
						[keywords.join(" "), eligible]
					)
				: { rows: [] },
			vector
				? this.db.query<{ id: string; distance: number }>(
						`SELECT g.policy_id::text AS id, g.search_embedding <=> $1::vector AS distance
				FROM generated_page g WHERE g.search_embedding IS NOT NULL AND g.id=ANY($2::bigint[])
				ORDER BY g.search_embedding <=> $1::vector LIMIT 30`,
						[JSON.stringify(vector), snapshots]
					)
				: { rows: [] }
		]);
		const scores = new Map<string, number>();
		lexical.rows.forEach((row, index) => scores.set(row.id, 2 / (index + 1)));
		const counted = new Set<string>();
		for (const [index, row] of semantic.rows.entries()) {
			if (row.distance > 0.3 || counted.has(row.id)) continue;
			counted.add(row.id);
			scores.set(row.id, (scores.get(row.id) ?? 0) + 2 / (index + 1));
		}
		return scores;
	}
}
