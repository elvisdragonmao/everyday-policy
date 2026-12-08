import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { pageFor, type Page } from "./catalog.js";

export const schemaVersion = 1;
export const promptVersion = "policy-page-v3";

function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([key, item]) => [key, canonical(item)])
		);
	}
	return value;
}

export function fingerprint(input: unknown) {
	return createHash("sha256")
		.update(JSON.stringify(canonical({ promptVersion, schemaVersion, input })))
		.digest("hex");
}

export async function publish(db: Pool | PoolClient, id: string, output: unknown, options: { hash: string; model: string }) {
	const page = pageFor(id, output);
	if (!page) throw new Error("Page does not satisfy PolicyPage or contains an invalid source reference");
	const result = await db.query(
		`INSERT INTO generated_page (policy_id,content_json,cited_ids,chart_json,model,input_hash)
		VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (policy_id,input_hash) DO NOTHING`,
		[id, JSON.stringify(page), JSON.stringify(page.documents.map(doc => doc.id)), JSON.stringify([...page.backgroundCharts, ...page.viewpointCharts]), options.model, options.hash]
	);
	return Boolean(result.rowCount);
}

export function verifyEvidence(page: Page, documents: Page["documents"], related: Page["relatedPolicies"], allowedNumbers: Set<number>) {
	const urls = new Map(documents.map(doc => [doc.id, doc.url]));
	const relatedIds = new Set(related.map(policy => policy.id));
	if (page.documents.some(doc => urls.get(doc.id) !== doc.url)) throw new Error("A published citation has an unrecognized ID or URL");
	if (page.relatedPolicies.some(policy => !relatedIds.has(policy.id))) throw new Error("A related policy is not in the supplied evidence");
	const social = new Set(documents.filter(doc => doc.kind === "social").map(doc => doc.id));
	if ([...page.summary, ...page.background, ...page.schemes, ...page.backgroundCharts].some(entry => entry.sourceIds.some(id => social.has(id)))) {
		throw new Error("A summary, background, scheme or background chart cites a social post");
	}
	if ([...page.backgroundCharts, ...page.viewpointCharts].some(chart => chart.points.some(point => !allowedNumbers.has(point.value)))) {
		throw new Error("A chart value is not in the supplied statistical records");
	}
}
