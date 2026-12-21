import type { Pool } from "pg";
import { modelErrors, readModel, type ApiModels } from "../../validation.js";
import type { GeneratedPage } from "./schema.js";
import { lawUrl } from "./tools.js";

type Page = ApiModels["PolicyPage"];
type Citation = Page["documents"][number];
type Chart = GeneratedPage["backgroundCharts"][number];

const fullWidth: Record<string, string> = { ",": "，", "?": "？", "!": "！", ":": "：", ";": "；" };

/** Half-width , ? ! : ; next to Chinese text become full-width; numbers such as 2,000 and parentheses are left alone. */
export function punctuate(text: string) {
	return text
		.replace(/(\p{Script=Han}|[」）》])\s?([,?!:;])/gu, (_, before: string, mark: string) => before + fullWidth[mark])
		.replace(/([,?!:;])\s?(\p{Script=Han}|[「（《])/gu, (_, mark: string, after: string) => fullWidth[mark] + after);
}

/** Apply `punctuate` to every string in the model's output. */
export function punctuateAll<T>(value: T): T {
	if (typeof value === "string") return punctuate(value) as T;
	if (Array.isArray(value)) return value.map(punctuateAll) as T;
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === "sourceIds" ? item : punctuateAll(item)])) as T;
	return value;
}

/** Everything the server removed from the model's output, for the log. */
export type Removed = { citations: string[]; entries: number; charts: string[]; relatedPolicies: string[] };

/**
 * Cited IDs that exist and may be cited: official web sources, and current laws with a 全國法規資料庫 code.
 * With `abandoned`, repealed laws too, titled 「（已廢止）」: only content about history (政策時光機) cites them.
 */
export async function citable(db: Pool, ids: string[], options: { abandoned?: boolean } = {}) {
	const sources = ids.filter(id => /^\d+$/.test(id));
	const laws = ids.filter(id => id.startsWith("law-")).map(id => id.slice(4));
	const found = new Map<string, Citation>();
	if (sources.length) {
		const { rows } = await db.query<{ id: string; title: string; url: string; publisher: string | null; date: string | null }>(
			`SELECT s.id::text, COALESCE(NULLIF(s.summary, ''), s.publisher, r.source_name) AS title, COALESCE(s.link, r.url) AS url, s.publisher, s.published_at::text AS date
			FROM source s LEFT JOIN raw_document r ON r.id = s.raw_document_id
			WHERE s.id = ANY($1::bigint[]) AND s.is_official AND COALESCE(s.link, r.url) ~* '^https?://'`,
			[sources]
		);
		for (const row of rows) {
			const title = row.title.length > 80 ? row.title.slice(0, 80) + "…" : row.title;
			found.set(row.id, { id: row.id, title, url: new URL(row.url).href, publisher: row.publisher ?? undefined, date: row.date ?? undefined, kind: "official" });
		}
	}
	if (laws.length) {
		const { rows } = await db.query<{ id: string; name: string; pcode: string; amended: string | null; abandoned: boolean }>(
			"SELECT id::text, name, moj_pcode AS pcode, last_amended::text AS amended, abandoned FROM law WHERE id = ANY($1::bigint[]) AND ($2 OR NOT abandoned) AND moj_pcode IS NOT NULL",
			[laws, options.abandoned ?? false]
		);
		for (const row of rows) {
			const title = row.abandoned ? `${row.name}（已廢止）` : row.name;
			found.set("law-" + row.id, { id: "law-" + row.id, title, url: lawUrl(row.pcode), publisher: "全國法規資料庫", date: row.amended ?? undefined, kind: "official" });
		}
	}
	return found;
}

export function validChartShape({ kind, points, unit, xAxisLabel }: Chart) {
	const values = points.map(p => p.value);
	const count = points.length;
	const percentages = unit === "%" && values.every(v => v >= 0 && v <= 100);
	switch (kind) {
		case "scatter":
			return count >= 2 && Boolean(xAxisLabel?.trim() && unit?.trim()) && points.every(p => p.xValue !== undefined);
		case "gauge":
			return count === 1 && percentages;
		case "radar":
			return count >= 3 && count <= 6 && percentages;
		case "funnel":
			return count >= 2 && count <= 6 && values[0]! > 0 && values.every((v, i) => v >= 0 && (!i || v <= values[i - 1]!));
		case "pie":
		case "distribution":
			return count >= 2 && values.every(v => v >= 0) && values.some(v => v > 0) && (unit !== "%" || Math.abs(values.reduce((a, b) => a + b, 0) - 100) < 0.1);
		case "line":
			return count >= 3;
		default:
			return true;
	}
}

/** A chart is kept only if every value is a recorded statistic from the sources it cites. */
async function chartAllowed(db: Pool, chart: Chart) {
	const sources = chart.sourceIds.filter(id => /^\d+$/.test(id));
	if (!sources.length || !validChartShape(chart)) return false;
	const { rows } = await db.query<{ number: string }>("SELECT DISTINCT number::text FROM statistic WHERE source_id = ANY($1::bigint[]) AND number IS NOT NULL", [sources]);
	const recorded = new Set(rows.map(row => Number(row.number)));
	return chart.points.every(point => recorded.has(point.value) && (point.xValue === undefined || recorded.has(point.xValue)));
}

/**
 * Turn the model's output into a PolicyPage for question page `id`. Citations the database does not hold
 * (or may not be cited) are removed, and so are entries left without any; charts whose values are not
 * recorded statistics are removed; related policies must have a page. Throws if nothing usable is left.
 */
export async function assemblePage(
	db: Pool,
	id: string,
	generated: GeneratedPage,
	options: { asOf: string; state: string; historical?: boolean; chartOptions?: ApiModels["ChartOptions"] }
): Promise<{ page: Page; removed: Removed }> {
	const output = punctuateAll(generated);
	const cited = [output.summary, output.background, output.backgroundCharts, output.schemes].flat().flatMap(entry => entry.sourceIds);
	const documents = await citable(db, [...new Set(cited)], { abandoned: options.historical });
	const removed: Removed = { citations: [...new Set(cited.filter(source => !documents.has(source)))], entries: 0, charts: [], relatedPolicies: [] };

	function keep<T extends { sourceIds: string[] }>(entries: T[]): T[] {
		return entries.flatMap(entry => {
			const sourceIds = entry.sourceIds.filter(source => documents.has(source));
			if (!sourceIds.length) {
				removed.entries++;
				return [];
			}
			return [{ ...entry, sourceIds }];
		});
	}
	async function keepCharts(charts: Chart[]) {
		const kept: Chart[] = [];
		for (const chart of keep(charts)) {
			const kind = chart.kind === "distribution" ? "pie" : chart.kind;
			if (!options.chartOptions?.excluded.some(item => item === kind) && (await chartAllowed(db, chart))) kept.push(chart);
			else removed.charts.push(chart.title);
		}
		return kept;
	}

	const summary = keep(output.summary);
	if (!summary.length) throw new Error("No summary point cites a document in the database");
	const backgroundCharts = await keepCharts(output.backgroundCharts);

	const relatedIds = [...new Set(output.relatedPolicyIds)];
	const related = relatedIds.length
		? (
				await db.query<{ id: string; name: string; summary: string | null }>(
					`SELECT p.id::text, p.name, p.short_summary AS summary FROM policy p
					WHERE p.id = ANY($1::bigint[]) AND EXISTS (SELECT 1 FROM generated_page g WHERE g.policy_id = p.id)`,
					[relatedIds]
				)
			).rows
		: [];
	removed.relatedPolicies = relatedIds.filter(policy => !related.some(row => row.id === policy));

	const sections = {
		summary,
		background: keep(output.background),
		backgroundCharts,
		schemes: keep(output.schemes)
	};
	// Documents in the order the page first cites them.
	const order = [
		...new Set(
			Object.values(sections)
				.flat()
				.flatMap(entry => entry.sourceIds)
		)
	];
	const page = {
		schemaVersion: 1,
		policy: { id: "page-" + id, title: output.title, state: options.state, summary: summary[0]!.text, tags: [output.category] },
		asOf: options.asOf,
		...sections,
		// The viewpoints section was dropped with the social sources; the PolicyPage contract keeps the fields for stored pages.
		viewpoints: [],
		viewpointCharts: [],
		documents: order.map(source => documents.get(source)!),
		relatedPolicies: related.map(row => ({ id: row.id, title: row.name, tags: [], ...(row.summary ? { summary: row.summary } : {}) }))
	};
	const valid = readModel("PolicyPage", page);
	if (!valid) throw new Error(`Generated page failed PolicyPage validation (${modelErrors("PolicyPage", page).join("; ")})`);
	return { page: valid, removed };
}
