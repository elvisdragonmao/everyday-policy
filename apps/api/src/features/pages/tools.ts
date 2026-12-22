/**
 * Read-only searches over the policy database, used by the page-generation model through the MCP server
 * (mcp-server.ts) and by analysis to find candidates. Every result carries the ID the page must cite:
 * a source's numeric ID, "law-<id>" for a law, or the policy ID.
 */
import type { Pool } from "pg";
import { collectEvidence, seriesName } from "../policies/generate.js";

const passageChars = 500;
const clip = (text: string, length = passageChars) => (text.length > length ? text.slice(0, length) + "…" : text);
const limitOf = (value: unknown, fallback: number, max: number) => Math.max(1, Math.min(max, Number.isInteger(value) ? (value as number) : fallback));

/** An official, web-linked source: the only kind a page may cite. */
const citableSource = `s.is_official AND COALESCE(s.link, r.url) ~* '^https?://'`;

/** Query embedding from the embed service, when EMBED_URL is set (vector search is then added to BM25). */
async function embed(text: string): Promise<number[] | undefined> {
	const url = process.env.EMBED_URL;
	if (!url) return;
	try {
		const response = await fetch(new URL("/embed", url), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ texts: [text] }),
			signal: AbortSignal.timeout(10_000)
		});
		if (!response.ok) return;
		return ((await response.json()) as { vectors: number[][] }).vectors[0];
	} catch {
		return;
	}
}

export type PolicyHit = { id: string; name: string; summary: string | null; measureType: string | null; hasPage: boolean };

/** Policies whose own documents best match the query (BM25 over their chunks), plus name matches. */
export async function searchPolicies(db: Pool, query: string, limit = 8): Promise<PolicyHit[]> {
	if (!query.trim()) return [];
	const { rows } = await db.query<PolicyHit>(
		`WITH hits AS (
			SELECT c.owner_id AS source_id, pdb.score(c.id) AS score FROM chunk c
			WHERE c.text ||| $1 AND c.owner_type = 'source'
			ORDER BY pdb.score(c.id) DESC, c.id LIMIT 300
		), ranked AS (
			SELECT ps.policy_id, max(h.score) AS score FROM hits h
			JOIN policy_source ps ON ps.source_id = h.source_id AND ps.found_by NOT IN ('similarity', 'llm')
			JOIN source s ON s.id = h.source_id AND s.is_official
			GROUP BY ps.policy_id
			UNION ALL
			SELECT p.id, 1000 FROM policy p WHERE p.name ILIKE '%' || $1 || '%'
		)
		SELECT p.id::text, p.name, p.short_summary AS summary, p.measure_type AS "measureType",
			EXISTS (SELECT 1 FROM generated_page g WHERE g.policy_id = p.id) AS "hasPage"
		FROM (SELECT policy_id, max(score) AS score FROM ranked GROUP BY policy_id) r JOIN policy p ON p.id = r.policy_id
		ORDER BY r.score DESC, p.id LIMIT $2`,
		[query, limit]
	);
	return rows.map(row => ({ ...row, summary: row.summary ? clip(row.summary, 200) : null }));
}

/** One policy's evidence, as the per-policy page generator sees it: its own text, related documents, laws, statistics and events. */
export async function policyEvidence(db: Pool, id: string) {
	const { evidence, documents } = await collectEvidence(db, id);
	return { ...evidence, documents: documents.map(({ id, title, publisher, date, url }) => ({ id, title, publisher, date, url })) };
}

export type DocumentHit = { id: string; title: string; publisher: string | null; date: string | null; url: string; policyIds: string[]; passages: string[] };

/** Passages from official documents (施政報告, 院會決議, plans…) that match the query. */
export async function searchDocuments(db: Pool, query: string, limit = 8): Promise<DocumentHit[]> {
	const vector = await embed(query);
	const { rows } = await db.query<{ source_id: string; text: string }>(
		`WITH keyword AS (
			SELECT c.id, c.owner_id, c.seq, c.text, row_number() OVER (ORDER BY pdb.score(c.id) DESC, c.id) AS rank
			FROM chunk c WHERE c.text ||| $1 AND c.owner_type = 'source'
			ORDER BY pdb.score(c.id) DESC, c.id LIMIT 60
		), semantic AS (
			SELECT c.id, c.owner_id, c.seq, c.text, row_number() OVER (ORDER BY c.embedding_qwen3 <=> $2::vector) AS rank
			FROM chunk c WHERE $2::vector IS NOT NULL AND c.owner_type = 'source' AND c.embedding_qwen3 IS NOT NULL
			ORDER BY c.embedding_qwen3 <=> $2::vector LIMIT 60
		), fused AS (
			SELECT id, owner_id, seq, text, sum(1.0 / (60 + rank)) AS score FROM (SELECT * FROM keyword UNION ALL SELECT * FROM semantic) x
			GROUP BY id, owner_id, seq, text
		)
		SELECT f.owner_id::text AS source_id, f.text FROM fused f
		JOIN source s ON s.id = f.owner_id LEFT JOIN raw_document r ON r.id = s.raw_document_id
		WHERE ${citableSource}
		ORDER BY f.score DESC, f.id LIMIT 40`,
		[query, vector ? JSON.stringify(vector) : null]
	);
	const bySource = new Map<string, string[]>();
	for (const row of rows) {
		if (!bySource.has(row.source_id) && bySource.size >= limit) continue;
		const passages = bySource.get(row.source_id) ?? [];
		if (passages.length < 2) bySource.set(row.source_id, [...passages, clip(row.text)]);
	}
	if (!bySource.size) return [];
	const sources = await db.query<Omit<DocumentHit, "passages">>(
		`SELECT s.id::text, COALESCE(NULLIF(s.summary, ''), s.publisher, r.source_name) AS title, s.publisher, s.published_at::text AS date,
			COALESCE(s.link, r.url) AS url,
			COALESCE((SELECT array_agg(DISTINCT ps.policy_id::text) FROM policy_source ps WHERE ps.source_id = s.id), '{}') AS "policyIds"
		FROM source s LEFT JOIN raw_document r ON r.id = s.raw_document_id WHERE s.id = ANY($1::bigint[])`,
		[[...bySource.keys()]]
	);
	const byId = new Map(sources.rows.map(source => [source.id, source]));
	return [...bySource].flatMap(([id, passages]) => {
		const source = byId.get(id);
		return source ? [{ ...source, title: clip(source.title, 120), passages }] : [];
	});
}

export type LawHit = { id: string; name: string; amended: string | null; url: string; articles: { no: string; text: string }[] };

/**
 * Articles of current (not repealed) laws that match the query, grouped by law. The index holds only article
 * text, which rarely repeats the law's own name, so laws named in the query are looked up by name: they come
 * first, with more and longer articles.
 */
export async function searchLaws(db: Pool, query: string, limit = 6): Promise<LawHit[]> {
	const { rows: candidates } = await db.query<{ id: string; name: string }>(
		`SELECT id::text, name FROM law
		WHERE NOT abandoned AND moj_pcode IS NOT NULL AND char_length(name) >= 3 AND position(name IN $1) > 0
		ORDER BY char_length(name) DESC, id LIMIT 8`,
		[query]
	);
	// Longest name first, removed once found: 「全民健康保險法」 must not also count as 「保險法」.
	let terms = query;
	const named = candidates.filter(law => {
		if (!terms.includes(law.name)) return false;
		terms = terms.replaceAll(law.name, " ");
		return true;
	});
	terms = terms.trim();
	const { rows } = await db.query<{ law_id: string; name: string; amended: string | null; pcode: string; no: string; text: string }>(
		`WITH named AS (
			SELECT c.owner_id AS article_id, pdb.score(c.id) AS score FROM chunk c
			WHERE c.text ||| $2 AND c.owner_type = 'law_article'
				AND c.owner_id IN (SELECT id FROM law_article WHERE law_id = ANY($3::bigint[]))
			ORDER BY pdb.score(c.id) DESC, c.id LIMIT 20
		), matched AS (
			SELECT c.owner_id AS article_id, pdb.score(c.id) AS score FROM chunk c
			WHERE c.text ||| $1 AND c.owner_type = 'law_article'
			ORDER BY pdb.score(c.id) DESC, c.id LIMIT 80
		), hits AS (
			SELECT article_id, max(score) AS score, bool_or(is_named) AS is_named
			FROM (SELECT *, true AS is_named FROM named UNION ALL SELECT *, false FROM matched) x GROUP BY article_id
		)
		SELECT l.id::text AS law_id, l.name, l.last_amended::text AS amended, l.moj_pcode AS pcode, a.article_no AS no, a.text
		FROM hits h JOIN law_article a ON a.id = h.article_id JOIN law l ON l.id = a.law_id
		WHERE NOT l.abandoned AND l.moj_pcode IS NOT NULL
		ORDER BY h.is_named DESC, h.score DESC, a.id`,
		[query, terms || query, named.map(law => law.id)]
	);
	const isNamed = new Set(named.map(law => "law-" + law.id));
	const laws = new Map<string, LawHit>();
	for (const row of rows) {
		const id = "law-" + row.law_id;
		if (!laws.has(id)) {
			if (laws.size >= limit) continue;
			laws.set(id, { id, name: row.name, amended: row.amended, url: lawUrl(row.pcode), articles: [] });
		}
		const law = laws.get(id)!;
		if (law.articles.length < (isNamed.has(id) ? 5 : 3)) law.articles.push({ no: row.no, text: clip(row.text, isNamed.has(id) ? 1500 : 400) });
	}
	return [...laws.values()];
}

export function lawUrl(pcode: string) {
	return `https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=${encodeURIComponent(pcode)}`;
}

export type SeriesHit = { name: string; unit: string | null; region: string | null; sourceId: string; source: string; points: { period: string | null; number: number }[] };

/** Official statistical series whose name contains every keyword, latest 12 points each. */
export async function searchStatistics(db: Pool, query: string, limit = 6): Promise<SeriesHit[]> {
	const terms = query
		.split(/[\s,，、]+/)
		.map(term => term.trim())
		.filter(Boolean)
		.slice(0, 5);
	if (!terms.length) return [];
	const { rows } = await db.query<{ name: string; unit: string | null; region: string | null; source_id: string; source: string; points: { period: string | null; number: string }[] }>(
		`WITH matched AS (
			SELECT st.* FROM statistic st
			WHERE st.number IS NOT NULL AND (SELECT bool_and(st.name ILIKE '%' || term || '%') FROM unnest($1::text[]) term)
		), series AS (
			SELECT name, unit, region, source_id, max(period) AS latest FROM matched GROUP BY name, unit, region, source_id
			ORDER BY latest DESC NULLS LAST, name LIMIT $2
		)
		SELECT s.name, s.unit, s.region, s.source_id::text, COALESCE(NULLIF(src.summary, ''), src.publisher, '') AS source,
			(SELECT jsonb_agg(jsonb_build_object('period', p.period, 'number', p.number::text) ORDER BY p.period)
				FROM (SELECT period, number FROM matched m WHERE m.name = s.name AND m.unit IS NOT DISTINCT FROM s.unit
					AND m.region IS NOT DISTINCT FROM s.region AND m.source_id = s.source_id ORDER BY period DESC NULLS LAST LIMIT 12) p) AS points
		FROM series s JOIN source src ON src.id = s.source_id`,
		[terms, limit]
	);
	return rows.map(row => ({
		name: seriesName(row.name),
		unit: row.unit,
		region: row.region,
		sourceId: row.source_id,
		source: clip(row.source, 80),
		points: row.points.map(point => ({ period: point.period, number: Number(point.number) }))
	}));
}

/** The tools the model can call. Each takes JSON arguments and returns JSON. */
export const toolDefinitions = [
	{
		name: "search_policies",
		description: "搜尋公共政策（施政計畫、方案、措施）。回傳政策 ID、名稱、摘要，以及是否已有政策頁 (hasPage)。",
		inputSchema: { type: "object", properties: { query: { type: "string", description: "中文關鍵字，例如「長照 補助」" }, limit: { type: "integer", minimum: 1, maximum: 15 } }, required: ["query"] },
		run: (db: Pool, input: Record<string, unknown>) => searchPolicies(db, String(input.query ?? ""), limitOf(input.limit, 8, 15))
	},
	{
		name: "get_policy_evidence",
		description: "取得一項政策的證據：本政策官方文件段落 (own)、相關官方文件 (related)、相關法規 (law)、統計數列 (statistics)、院會與施政報告紀錄 (events) 與可引用的 documents。",
		inputSchema: { type: "object", properties: { policy_id: { type: "string", description: "search_policies 回傳的政策 ID" } }, required: ["policy_id"] },
		run: (db: Pool, input: Record<string, unknown>) => {
			const id = String(input.policy_id ?? "");
			if (!/^[1-9]\d{0,18}$/.test(id)) throw new Error("policy_id must be a numeric policy ID");
			return policyEvidence(db, id);
		}
	},
	{
		name: "search_documents",
		description: "搜尋官方文件（施政報告、院會決議、計畫書等）的段落。回傳文件 ID（引用時使用）、標題、發布機關、日期、網址與段落。",
		inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 10 } }, required: ["query"] },
		run: (db: Pool, input: Record<string, unknown>) => searchDocuments(db, String(input.query ?? ""), limitOf(input.limit, 8, 10))
	},
	{
		name: "search_laws",
		description:
			"搜尋現行法規條文（已廢止的法規不會出現）。query 寫出法規全名時，會先回傳那部法規裡最相關的條文，內容也較完整，例如「就業保險法 給付期間」。回傳法規 ID (law-<id>，引用時使用)、名稱、最近修正日與條文。",
		inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 10 } }, required: ["query"] },
		run: (db: Pool, input: Record<string, unknown>) => searchLaws(db, String(input.query ?? ""), limitOf(input.limit, 6, 10))
	},
	{
		name: "search_statistics",
		description: "搜尋官方統計數列，名稱需包含所有關鍵字（用空白分隔，例如「失業率 15 19」或「消費者物價 租金」）。回傳數列名稱、單位、地區、來源文件 ID (sourceId) 與各期數值。",
		inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 10 } }, required: ["query"] },
		run: (db: Pool, input: Record<string, unknown>) => searchStatistics(db, String(input.query ?? ""), limitOf(input.limit, 6, 10))
	}
] as const;
