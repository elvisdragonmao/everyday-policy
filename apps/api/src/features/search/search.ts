import type { SearchHit } from "@everyday-policy/contracts";
import type { Pool } from "pg";

// Mirror of the Python pipeline's search.py so query-time search runs in the API (plan §7). The SQL
// — ParadeDB BM25 with paradedb.match, pgvector cosine, per-type retrieval, reciprocal rank fusion,
// and the policy rollup — is kept deliberately close to the Python so the two stay in step.

const CANDIDATE_TYPES = ["policy", "source", "law_article"] as const;
const RRF_K = 60;
const PER_TYPE = 20;

type ChunkRow = { id: number; owner_type: string; owner_id: number; seq: number; text: string };

/** Embed the query via the sidecar; throws if it is unreachable so the caller can degrade to keyword. */
export async function embedQuery(endpoint: string, query: string, signal?: AbortSignal): Promise<number[]> {
	const response = await fetch(`${endpoint.replace(/\/$/, "")}/embed`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ texts: [query] }),
		signal
	});
	if (!response.ok) {
		throw new Error(`embed sidecar returned ${response.status}`);
	}
	const body = (await response.json()) as { vectors: number[][] };
	const vector = body.vectors[0];
	if (!vector) {
		throw new Error("embed sidecar returned no vector");
	}
	return vector;
}

function vectorLiteral(vector: number[]): string {
	return `[${vector.map(value => value.toFixed(8)).join(",")}]`;
}

/** Merge ranked id lists: each contributes 1/(k + rank) to an id's score. Returns ids best-first. */
function reciprocalRankFusion(lists: number[][], k = RRF_K): Array<[number, number]> {
	const scores = new Map<number, number>();
	for (const ranked of lists) {
		ranked.forEach((id, rank) => {
			scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank + 1));
		});
	}
	return [...scores.entries()].sort((a, b) => b[1] - a[1]);
}

/** Drop fused results stuck at the floor score 1/(k+1) — a chunk found by only one ranked list, so
 * BM25 and vector never agreed. Off-topic queries put every candidate at that floor (≈0.016), which
 * reads as a page of ranked noise; keeping only above-floor (corroborated) results collapses it. But
 * a natural-language query can legitimately leave its whole set at the floor, so if nothing clears it
 * we keep everything rather than return an empty page. Mirror of drop_rrf_floor in search.py. */
function dropRrfFloor(fused: Array<[number, number]>, k = RRF_K): Array<[number, number]> {
	const floor = 1 / (k + 1);
	const above = fused.filter(([, score]) => score > floor + 1e-9);
	return above.length > 0 ? above : fused;
}

async function bm25Ids(db: Pool, query: string, limit: number, ownerType?: string): Promise<number[]> {
	const sql = ownerType
		? "SELECT id FROM chunk WHERE id @@@ paradedb.match('text', $1) AND owner_type = $2 ORDER BY paradedb.score(id) DESC LIMIT $3"
		: "SELECT id FROM chunk WHERE id @@@ paradedb.match('text', $1) ORDER BY paradedb.score(id) DESC LIMIT $2";
	const params = ownerType ? [query, ownerType, limit] : [query, limit];
	const result = await db.query<{ id: number }>(sql, params);
	return result.rows.map(row => row.id);
}

async function vectorIds(db: Pool, vector: string, limit: number, ownerType?: string): Promise<number[]> {
	const sql = ownerType
		? "SELECT id FROM chunk WHERE embedding IS NOT NULL AND owner_type = $1 ORDER BY embedding <=> $2::vector LIMIT $3"
		: "SELECT id FROM chunk WHERE embedding IS NOT NULL ORDER BY embedding <=> $1::vector LIMIT $2";
	const params = ownerType ? [ownerType, vector, limit] : [vector, limit];
	const result = await db.query<{ id: number }>(sql, params);
	return result.rows.map(row => row.id);
}

/** A BM25 and a vector ranked list per owner type, so one type cannot crowd the others out of a
 * single global top-k (law articles are ~99% of chunks). */
async function perTypeCandidateLists(db: Pool, query: string, vector: string, types: readonly string[]): Promise<number[][]> {
	const lists = await Promise.all(types.flatMap(ownerType => [bm25Ids(db, query, PER_TYPE, ownerType), vectorIds(db, vector, PER_TYPE, ownerType)]));
	return lists;
}

/** Resolve owner (type, id) pairs to human labels, batched per type. */
type OwnerInfo = { label: string; link: string | null };

/** Resolve owner (type, id) pairs to a human label and a link to the source document, batched per
 * type. law → the article on 全國法規 by PCode; source → its stored link; policy → its hub url. */
async function ownerInfoFor(db: Pool, owners: Array<{ ownerType: string; ownerId: number }>): Promise<Map<string, OwnerInfo>> {
	const info = new Map<string, OwnerInfo>();
	const key = (type: string, id: number) => `${type}:${id}`;
	const idsByType = new Map<string, number[]>();
	for (const { ownerType, ownerId } of owners) {
		idsByType.set(ownerType, [...(idsByType.get(ownerType) ?? []), ownerId]);
	}

	const lawIds = idsByType.get("law_article");
	if (lawIds?.length) {
		const rows = await db.query<{ id: number; name: string; article_no: string; moj_pcode: string | null }>(
			"SELECT a.id, l.name, a.article_no, l.moj_pcode FROM law_article a JOIN law l ON l.id = a.law_id WHERE a.id = ANY($1)",
			[lawIds]
		);
		for (const row of rows.rows) {
			const link = row.moj_pcode ? `https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=${row.moj_pcode}` : null;
			info.set(key("law_article", row.id), { label: `${row.name} ${row.article_no}`, link });
		}
	}
	const sourceIds = idsByType.get("source");
	if (sourceIds?.length) {
		const rows = await db.query<{ id: number; summary: string | null; publisher: string | null; link: string | null }>("SELECT id, summary, publisher, link FROM source WHERE id = ANY($1)", [
			sourceIds
		]);
		for (const row of rows.rows) info.set(key("source", row.id), { label: (row.summary || row.publisher || `source#${row.id}`).trim(), link: row.link });
	}
	const policyIds = idsByType.get("policy");
	if (policyIds?.length) {
		const rows = await db.query<{ id: number; name: string; url: string | null }>("SELECT id, name, url FROM policy WHERE id = ANY($1)", [policyIds]);
		for (const row of rows.rows) info.set(key("policy", row.id), { label: row.name, link: row.url });
	}
	return info;
}

/** Fetch chunk rows for the fused ids and attach each one's fused score, label and link, best-first. */
async function chunkHits(db: Pool, fused: Array<[number, number]>): Promise<SearchHit[]> {
	if (!fused.length) return [];
	const ids = fused.map(([id]) => id);
	const scoreById = new Map(fused);
	const rows = await db.query<ChunkRow>("SELECT id, owner_type, owner_id, seq, text FROM chunk WHERE id = ANY($1)", [ids]);
	const byId = new Map(rows.rows.map(row => [row.id, row]));
	const info = await ownerInfoFor(
		db,
		rows.rows.map(row => ({ ownerType: row.owner_type, ownerId: row.owner_id }))
	);
	const hits: SearchHit[] = [];
	for (const id of ids) {
		const row = byId.get(id);
		if (!row) continue;
		const owner = info.get(`${row.owner_type}:${row.owner_id}`);
		hits.push({
			ownerType: row.owner_type,
			ownerId: row.owner_id,
			seq: row.seq,
			score: scoreById.get(id) ?? 0,
			label: owner?.label ?? `${row.owner_type}#${row.owner_id}`,
			text: row.text,
			link: owner?.link ?? null,
			evidence: null,
			attribution: null
		});
	}
	return hits;
}

type LinkRef = { label: string; link: string | null };

/** Every law (policy_law) and source (policy_source) linking back to each policy — the full
 * attribution from the knowledge graph, keyed by policy id (as a string to dodge bigint coercion). */
async function attributionFor(db: Pool, policyIds: Array<number | string>): Promise<Map<string, { laws: LinkRef[]; sources: LinkRef[] }>> {
	const out = new Map<string, { laws: LinkRef[]; sources: LinkRef[] }>();
	for (const id of policyIds) out.set(String(id), { laws: [], sources: [] });
	if (!policyIds.length) return out;

	const laws = await db.query<{ policy_id: string; name: string; moj_pcode: string | null }>(
		"SELECT pl.policy_id, l.name, l.moj_pcode FROM policy_law pl JOIN law l ON l.id = pl.law_id WHERE pl.policy_id = ANY($1) ORDER BY l.name",
		[policyIds]
	);
	for (const row of laws.rows) {
		out.get(String(row.policy_id))?.laws.push({ label: row.name, link: row.moj_pcode ? `https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=${row.moj_pcode}` : null });
	}
	const sources = await db.query<{ policy_id: string; summary: string | null; publisher: string | null; link: string | null }>(
		"SELECT ps.policy_id, s.summary, s.publisher, s.link FROM policy_source ps JOIN source s ON s.id = ps.source_id WHERE ps.policy_id = ANY($1)",
		[policyIds]
	);
	for (const row of sources.rows) {
		out.get(String(row.policy_id))?.sources.push({ label: (row.summary || row.publisher || `source#${row.policy_id}`).trim(), link: row.link });
	}
	return out;
}

/** BM25 rows (id + score) for one owner type. */
async function keywordRowsByType(db: Pool, query: string, limit: number, ownerType: string): Promise<Array<[number, number]>> {
	const rows = await db.query<{ id: number; score: number }>(
		"SELECT id, paradedb.score(id) AS score FROM chunk WHERE id @@@ paradedb.match('text', $1) AND owner_type = $2 ORDER BY score DESC LIMIT $3",
		[query, ownerType, limit]
	);
	return rows.rows.map(row => [row.id, row.score]);
}

export async function keywordSearch(db: Pool, query: string, limit: number): Promise<SearchHit[]> {
	// Retrieve BM25 top-`limit` PER owner type, so a policy/source match is not crowded out of a
	// single global top-k by law articles (~99% of chunks). Combined and sorted by BM25 score.
	const perType = await Promise.all(CANDIDATE_TYPES.map(type => keywordRowsByType(db, query, limit, type)));
	const fused = perType.flat().sort((a, b) => b[1] - a[1]);
	return chunkHits(db, fused);
}

export async function hybridSearch(db: Pool, vector: number[], query: string, limit: number): Promise<SearchHit[]> {
	const lists = await perTypeCandidateLists(db, query, vectorLiteral(vector), CANDIDATE_TYPES);
	return chunkHits(db, dropRrfFloor(reciprocalRankFusion(lists)).slice(0, limit));
}

/** Roll per-type (policy + source) hits up to the policy they are evidence for, ranked by best chunk. */
export async function policySearch(db: Pool, vector: number[], query: string, limit: number): Promise<SearchHit[]> {
	const lists = await perTypeCandidateLists(db, query, vectorLiteral(vector), ["policy", "source"]);
	const fused = dropRrfFloor(reciprocalRankFusion(lists));
	const scoreByChunk = new Map(fused);
	const ids = fused.map(([id]) => id);
	if (!ids.length) return [];

	const mapping = await db.query<{ chunk_id: number; policy_id: number }>(
		`SELECT c.id AS chunk_id, c.owner_id AS policy_id FROM chunk c WHERE c.id = ANY($1) AND c.owner_type = 'policy'
		 UNION ALL
		 SELECT c.id AS chunk_id, ps.policy_id FROM chunk c JOIN policy_source ps ON ps.source_id = c.owner_id
		 WHERE c.id = ANY($1) AND c.owner_type = 'source'`,
		[ids]
	);

	// best (max) chunk score per policy, keeping the chunk that earned it
	const best = new Map<number, { score: number; chunkId: number }>();
	for (const { chunk_id, policy_id } of mapping.rows) {
		const score = scoreByChunk.get(chunk_id);
		if (score === undefined) continue;
		const current = best.get(policy_id);
		if (!current || score > current.score) best.set(policy_id, { score, chunkId: chunk_id });
	}
	const ranked = [...best.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, limit);
	if (!ranked.length) return [];

	const chunkRows = await db.query<ChunkRow>("SELECT id, owner_type, owner_id, seq, text FROM chunk WHERE id = ANY($1)", [ranked.map(([, v]) => v.chunkId)]);
	const chunkById = new Map(chunkRows.rows.map(row => [row.id, row]));
	// Resolve both the policies and the owners of the matched chunks — a matched source chunk becomes
	// the "evidence" (the document that links back to the policy), which makes the hit explainable.
	const owners = ranked.map(([policyId]) => ({ ownerType: "policy", ownerId: policyId }));
	for (const row of chunkRows.rows) if (row.owner_type === "source") owners.push({ ownerType: "source", ownerId: row.owner_id });
	const info = await ownerInfoFor(db, owners);
	// the full set of laws + sources linking back to each shown policy (the attribution)
	const attribution = await attributionFor(
		db,
		ranked.map(([policyId]) => policyId)
	);

	return ranked.map(([policyId, { score, chunkId }]) => {
		const chunk = chunkById.get(chunkId);
		const policy = info.get(`policy:${policyId}`);
		// evidence: the matched chunk's source document (null when the policy matched on its own summary)
		const evidence =
			chunk && chunk.owner_type === "source"
				? { ownerType: "source", label: info.get(`source:${chunk.owner_id}`)?.label ?? `source#${chunk.owner_id}`, link: info.get(`source:${chunk.owner_id}`)?.link ?? null }
				: null;
		return {
			ownerType: "policy",
			ownerId: policyId,
			seq: chunk?.seq ?? 0,
			score,
			label: policy?.label ?? `policy#${policyId}`,
			text: chunk?.text ?? "",
			link: policy?.link ?? null,
			evidence,
			attribution: attribution.get(String(policyId)) ?? { laws: [], sources: [] }
		};
	});
}
