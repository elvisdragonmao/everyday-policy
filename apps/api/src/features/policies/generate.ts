import type { Pool } from "pg";
import { modelErrors } from "../../validation.js";
import { runNative, type NativeProvider } from "../ai/native.js";
import { readPrompt } from "../ai/prompts.js";
import { selectedModel } from "../ai/providers.js";
import { isPolicyId, pageFor, type Page } from "./catalog.js";
import { fingerprint, publish, verifyEvidence } from "./publication.js";

/** How much of each evidence type the model sees. Everything stays in the database; these only bound one prompt. */
export const limits = {
	ownDocuments: 4, // the policy's own official sources
	ownChars: 6000, // reading-order text across them
	related: 5, // related official documents (relate's top N)
	laws: 5,
	lawArticles: 3, // cited articles per law
	statistics: 30, // rows across all linked series, best concept first (link-statistics scores)
	events: 10,
	relatedPolicies: 5,
	passages: 3, // best passages per related document
	queryChunks: 40, // own chunks used to pick those passages
	passageChars: 600
};

type Kind = "own" | "related" | "law";
type Evidence = { id: string; type: Kind; title: string; passages: string[] };
type SourceRow = { id: string; url: string; publisher: string | null; date: string | null; title: string; official: boolean };

const sourceColumns = `s.id::text, COALESCE(s.link,r.url) AS url, s.publisher, s.published_at::text AS date,
	COALESCE(NULLIF(s.summary,''),s.publisher,r.source_name) AS title, s.is_official AS official`;
const own = `ps.found_by NOT IN ('similarity','llm') AND s.is_official`;

type Series = { name: string; unit: string | null; region: string | null; sourceId: string; points: { period: string | null; number: number }[] };

/**
 * A series label for people, same rules as the pipeline's link_statistics.clean_item:
 * "消費者物價基本分類指數 / (2)學雜費(指數基期：民國110年=100) (年增率(%))" → "消費者物價基本分類指數 / 學雜費 年增率",
 * "人力資源調查失業率 / age 45 49" → "人力資源調查失業率 / 45至49歲".
 */
export function seriesName(name: string) {
	const at = name.indexOf(" / ");
	if (at < 0) return name;
	let item = name.slice(at + 3);
	const yearOnYear = item.endsWith(" (年增率(%))");
	item = item
		.replace(/ \(年增率\(%\)\)$/, "")
		.replace(/\(指數基期：[^)]*\)/g, "")
		.trim();
	const age = /^age (\d+) (\d+|over)$/.exec(item);
	if (age) item = age[2] === "over" ? `${age[1]}歲以上` : `${age[1]}至${age[2]}歲`;
	else
		item = item
			.replace(/^(?:[一二三四五六七八九十]+\.|\d+\.|\(\d+\))/, "")
			.replace(/\s+[A-Za-z][A-Za-z ,&'-]*/g, " ")
			.replace("金額", " ")
			.replace(/\s+/g, " ")
			.trim();
	return `${name.slice(0, at)} / ${item}${yearOnYear ? " 年增率" : ""}`;
}

function clip(text: string, length = limits.passageChars) {
	return text.length > length ? text.slice(0, length) + "…" : text;
}

function citation(source: SourceRow): Page["documents"][number] {
	return {
		id: source.id,
		title: source.title ?? source.url,
		url: new URL(source.url).href,
		publisher: source.publisher ?? undefined,
		date: source.date ?? undefined,
		kind: source.official ? "official" : "social"
	};
}

/** Each document's best passages: chunks closest (cosine, qwen3) to any of the policy's own chunks, in reading order. */
async function passages(db: Pool, ownIds: string[], documentIds: string[]) {
	const result = new Map<string, string[]>();
	if (!documentIds.length) return result;
	const { rows } = await db.query<{ owner: string; text: string }>(
		ownIds.length
			? `WITH q AS (
					SELECT embedding_qwen3 AS e FROM chunk
					WHERE owner_type='source' AND owner_id = ANY($1::bigint[]) AND embedding_qwen3 IS NOT NULL
					ORDER BY owner_id, seq LIMIT $4
				), scored AS (
					SELECT c.owner_id, c.seq, c.text, max(1 - (c.embedding_qwen3 <=> q.e)) AS sim
					FROM chunk c CROSS JOIN q
					WHERE c.owner_type='source' AND c.owner_id = ANY($2::bigint[]) AND c.embedding_qwen3 IS NOT NULL
					GROUP BY c.id
				), ranked AS (
					SELECT *, row_number() OVER (PARTITION BY owner_id ORDER BY sim DESC, seq) AS n FROM scored
				)
				SELECT owner_id::text AS owner, text FROM ranked WHERE n <= $3 ORDER BY owner_id, seq`
			: `SELECT owner_id::text AS owner, text FROM (
					SELECT owner_id, seq, text, row_number() OVER (PARTITION BY owner_id ORDER BY seq) AS n
					FROM chunk WHERE owner_type='source' AND owner_id = ANY($2::bigint[])
				) c WHERE n <= $3 ORDER BY owner_id, seq`,
		[ownIds, documentIds, limits.passages, limits.queryChunks]
	);
	for (const row of rows) result.set(row.owner, [...(result.get(row.owner) ?? []), clip(row.text)]);
	return result;
}

/** The policy's own text in reading order, within one character budget shared by its own documents. */
async function ownText(db: Pool, ownIds: string[]) {
	const { rows } = await db.query<{ owner: string; text: string }>(
		`SELECT owner_id::text AS owner, text FROM chunk WHERE owner_type='source' AND owner_id = ANY($1::bigint[]) ORDER BY array_position($1::bigint[], owner_id), seq`,
		[ownIds]
	);
	const result = new Map<string, string[]>();
	let budget = limits.ownChars;
	for (const row of rows) {
		if (budget <= 0) break;
		const text = clip(row.text, budget);
		budget -= text.length;
		result.set(row.owner, [...(result.get(row.owner) ?? []), text]);
	}
	return result;
}

export async function collectEvidence(db: Pool, id: string) {
	const [policyResult, ownResult, relatedResult, lawResult, statisticResult, eventResult, policyResultRelated] = await Promise.all([
		db.query<{ name: string; short_summary: string | null; measure_type: string | null }>("SELECT name, short_summary, measure_type FROM policy WHERE id=$1", [id]),
		db.query<SourceRow>(
			`SELECT ${sourceColumns} FROM policy_source ps JOIN source s ON s.id=ps.source_id LEFT JOIN raw_document r ON r.id=s.raw_document_id
			WHERE ps.policy_id=$1 AND ${own} AND COALESCE(s.link,r.url) ~* '^https?://'
			ORDER BY (ps.found_by='manual') DESC, ps.score DESC NULLS LAST, s.id LIMIT $2`,
			[id, limits.ownDocuments]
		),
		db.query<SourceRow>(
			`SELECT ${sourceColumns} FROM policy_source ps JOIN source s ON s.id=ps.source_id LEFT JOIN raw_document r ON r.id=s.raw_document_id
			WHERE ps.policy_id=$1 AND ps.found_by IN ('similarity','llm') AND s.is_official AND COALESCE(s.link,r.url) ~* '^https?://'
			ORDER BY ps.score DESC NULLS LAST, s.id LIMIT $2`,
			[id, limits.related]
		),
		db.query<{ id: string; name: string; pcode: string; amended: string | null; summary: string | null; articles: { no: string; text: string }[] }>(
			`SELECT l.id::text, l.name, l.moj_pcode AS pcode, l.last_amended::text AS amended, l.summary,
				COALESCE((SELECT jsonb_agg(jsonb_build_object('no',a.article_no,'text',a.text) ORDER BY a.id)
					FROM (SELECT * FROM law_article a WHERE a.law_id=l.id AND a.article_no = ANY(pl.articles) ORDER BY a.id LIMIT $3) a), '[]') AS articles
			FROM policy_law pl JOIN law l ON l.id=pl.law_id
			WHERE pl.policy_id=$1 AND l.moj_pcode IS NOT NULL AND NOT l.abandoned
			ORDER BY (pl.found_by='manual') DESC, pl.score DESC NULLS LAST, cardinality(pl.articles) DESC, l.id LIMIT $2`,
			[id, limits.laws, limits.lawArticles]
		),
		db.query<{ name: string; number: string; unit: string | null; period: string | null; region: string | null; source: SourceRow | null }>(
			`SELECT st.name, st.number::text, st.unit, st.period, st.region,
				(SELECT to_jsonb(x) FROM (SELECT ${sourceColumns} FROM source s LEFT JOIN raw_document r ON r.id=s.raw_document_id WHERE s.id=st.source_id) x) AS source
			FROM policy_statistic ps JOIN statistic st ON st.id=ps.statistic_id
			WHERE ps.policy_id=$1 AND st.number IS NOT NULL ORDER BY ps.score DESC NULLS LAST, st.id LIMIT $2`,
			[id, limits.statistics]
		),
		db.query<{ stage: string; date: string | null; source: SourceRow | null }>(
			`SELECT e.stage, e.date::text,
				(SELECT to_jsonb(x) FROM (SELECT ${sourceColumns} FROM source s LEFT JOIN raw_document r ON r.id=s.raw_document_id WHERE s.id=e.source_id) x) AS source
			FROM policy_event e WHERE e.policy_id=$1 ORDER BY e.date DESC NULLS LAST, e.id LIMIT $2`,
			[id, limits.events]
		),
		db.query<{ id: string; name: string }>(
			`SELECT p.id::text, p.name FROM policy_policy l JOIN policy p ON p.id=l.related_policy_id
			WHERE l.policy_id=$1 AND EXISTS (SELECT 1 FROM generated_page g WHERE g.policy_id=p.id)
			ORDER BY l.score DESC NULLS LAST, p.id LIMIT $2`,
			[id, limits.relatedPolicies]
		)
	]);

	const row = policyResult.rows[0];
	if (!row) throw new Error("Policy not found");
	const ownIds = ownResult.rows.map(source => source.id);
	const [ownPassages, relatedPassages] = await Promise.all([
		ownText(db, ownIds),
		passages(
			db,
			ownIds,
			relatedResult.rows.map(source => source.id)
		)
	]);

	const documents = new Map<string, Page["documents"][number]>();
	const sources: Evidence[] = [];
	const add = (source: SourceRow, type: Kind, text: string[]) => {
		if (documents.has(source.id) || !/^https?:\/\//i.test(source.url)) return;
		documents.set(source.id, citation(source));
		sources.push({ id: source.id, type, title: source.title ?? source.url, passages: text });
	};
	for (const source of ownResult.rows) add(source, "own", ownPassages.get(source.id) ?? []);
	for (const source of relatedResult.rows) add(source, "related", relatedPassages.get(source.id) ?? []);
	for (const law of lawResult.rows) {
		const lawId = "law-" + law.id;
		documents.set(lawId, {
			id: lawId,
			title: law.name,
			url: `https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=${encodeURIComponent(law.pcode)}`,
			publisher: "全國法規資料庫",
			date: law.amended ?? undefined,
			kind: "official"
		});
		const text = law.articles.map(article => `第${article.no}條：${clip(article.text)}`);
		sources.push({ id: lawId, type: "law", title: law.name, passages: text.length ? text : law.summary ? [clip(law.summary)] : [] });
	}
	// Statistics and events cite their own source, which joins the citable documents without passages.
	const cite = (source: SourceRow | null) => {
		if (!source || !/^https?:\/\//i.test(source.url)) return undefined;
		if (!documents.has(source.id)) documents.set(source.id, citation(source));
		return source.id;
	};
	// Rows of one series (same name, unit, region and source) go together, oldest period first, so the model can chart them.
	const series = new Map<string, Series>();
	for (const stat of statisticResult.rows) {
		const sourceId = cite(stat.source);
		if (!sourceId) continue;
		const key = JSON.stringify([stat.name, stat.unit, stat.region, sourceId]);
		if (!series.has(key)) series.set(key, { name: seriesName(stat.name), unit: stat.unit, region: stat.region, sourceId, points: [] });
		series.get(key)!.points.push({ period: stat.period, number: Number(stat.number) });
	}
	const statistics = [...series.values()].map(item => ({ ...item, points: item.points.sort((a, b) => (a.period ?? "").localeCompare(b.period ?? "")) }));
	const events = eventResult.rows.flatMap(event => {
		const sourceId = cite(event.source);
		return sourceId ? [{ stage: event.stage, date: event.date, sourceId }] : [];
	});

	return {
		row,
		documents: [...documents.values()],
		evidence: {
			policy: { id, title: row.name, tags: row.measure_type ? [row.measure_type] : [] },
			sources,
			statistics,
			events,
			relatedPolicies: policyResultRelated.rows.map(policy => ({ id: policy.id, title: policy.name, tags: [] }))
		}
	};
}

type Collected = Awaited<ReturnType<typeof collectEvidence>>;

/** The exact text the model is sent for one policy. */
/** The policy-page prompt (prompts/policy-page.md) followed by the evidence. */
export async function prompt({ evidence, documents }: Pick<Collected, "evidence" | "documents">, asOf: string) {
	const instructions = await readPrompt("policy-page.md");
	return { text: instructions.text + "\n\n" + JSON.stringify({ ...evidence, documents, asOf }), version: instructions.version };
}

export async function generate(db: Pool, id: string, provider: NativeProvider | "mock", requestedModel?: string) {
	const model = provider === "mock" ? requestedModel : selectedModel(provider, requestedModel);
	if (!isPolicyId(id)) throw new Error("Usage: policy generate <numeric policy ID>");
	const { row, documents, evidence } = await collectEvidence(db, id);
	if (!evidence.sources.some(source => source.type === "own")) throw new Error("No official source text for this policy");
	const asOf = new Date().toISOString().slice(0, 10);
	const input = await prompt({ evidence, documents }, asOf);
	const hash = fingerprint({ provider, model, evidence, documents, instructions: input.version });
	const previous = await db.query("SELECT 1 FROM generated_page WHERE policy_id=$1 AND input_hash=$2", [id, hash]);
	if (previous.rowCount) return { policyId: id, skipped: true };

	const firstOwn = evidence.sources.find(source => source.type === "own")!.id;
	const output =
		provider !== "mock"
			? await runNative(provider, input.text, { model, timeoutMs: 180_000, trace: "policy-page" })
			: {
					schemaVersion: 1,
					policy: evidence.policy,
					asOf,
					summary: row.short_summary ? [{ text: row.short_summary, sourceIds: [firstOwn] }] : [],
					background: [],
					schemes: [],
					viewpoints: [],
					viewpointCharts: [],
					backgroundCharts: evidence.statistics.slice(0, 5).map(stat => ({
						kind: "line",
						title: stat.name,
						unit: stat.unit ?? undefined,
						scope: stat.region ?? undefined,
						sourceIds: [stat.sourceId],
						points: stat.points.map(point => ({ label: point.period ?? "", value: point.number }))
					})),
					documents,
					relatedPolicies: evidence.relatedPolicies
				};
	// No viewpoints section: drop whatever the model wrote there.
	const page = pageFor(id, { ...(output as object), viewpoints: [], viewpointCharts: [] });
	if (!page) {
		const reasons = modelErrors("PolicyPage", output);
		throw new Error(`Model output failed PolicyPage validation (${reasons.length ? reasons.join("; ") : "unknown citation or URL"}); previous page retained`);
	}
	verifyEvidence(page, documents, evidence.relatedPolicies, new Set(evidence.statistics.flatMap(stat => stat.points.map(point => point.number))));
	const written = await publish(db, id, page, { hash, model: model ? `${provider}:${model}` : provider });
	return { policyId: id, skipped: !written };
}
