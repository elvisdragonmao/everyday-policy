/**
 * The independent audit of written 人生慘局卡 (prompts/crisis-audit.md); see features/audit/audit.ts for the
 * verdicts. A revision_required card gets the findings as feedback on the next `cards generate --id`; a
 * rejected one is rejected.
 */
import type { Pool } from "pg";
import { readPrompt } from "../ai/prompts.js";
import { choiceFor } from "../ai/settings.js";
import { flaggedCount, modelName, runAudit, type AuditStatus } from "../audit/audit.js";

export type AuditResult = { id: string; title: string; status: AuditStatus | "error"; summary?: string; flagged?: number };

/** Audit written cards waiting for review: the given IDs, or up to `limit` not audited since they were written. */
export async function auditCards(db: Pool, options: { ids?: string[]; limit: number; report?: (message: string) => void }): Promise<AuditResult[]> {
	const report = options.report ?? (() => {});
	const [prompt, choice] = await Promise.all([readPrompt("crisis-audit.md"), choiceFor(db, "generation")]);
	const { rows } = await db.query<{ id: string; version: string; card: Record<string, unknown>; screening: Record<string, unknown>; title: string; news: Record<string, unknown> }>(
		`SELECT c.id::text, c.updated_at::text AS version, c.content_json AS card, c.screening, COALESCE(c.content_json->'front'->>'title', '') AS title,
			jsonb_build_object('title', s.summary, 'publisher', s.publisher, 'publishedDate', s.published_at, 'url', s.link, 'body', left(COALESCE(r.raw_text, ''), 8000)) AS news
		FROM crisis_card c JOIN source s ON s.id = c.source_id JOIN raw_document r ON r.id = s.raw_document_id
		WHERE c.content_json IS NOT NULL AND ${options.ids ? "c.id = ANY($2::bigint[])" : "c.status = 'pending_review' AND c.audit_status IS NULL"}
		ORDER BY c.id LIMIT $1`,
		options.ids ? [options.limit, options.ids] : [options.limit]
	);
	report(`這次查核 ${rows.length} 張卡片`);
	const results: AuditResult[] = [];
	for (const row of rows) {
		try {
			const { droppedFacts: _, ...screening } = row.screening as { droppedFacts?: unknown };
			const { audit, status } = await runAudit(db, choice, prompt.text, "要查核的卡片", { card: row.card, screening, news: row.news }, "crisis-audit");
			const { rowCount } = await db.query(
				`UPDATE crisis_card SET audit = $2, audit_status = $3, audit_model = $4, audit_prompt = $5, audited_at = now(), updated_at = now(),
					status = CASE WHEN $3 = 'rejected' THEN 'rejected' ELSE status END,
					rejection_reason = CASE WHEN $3 = 'rejected' THEN '查核退回：' || $6 ELSE rejection_reason END
				WHERE id = $1 AND updated_at = $7::timestamptz AND content_json = $8::jsonb`,
				[row.id, audit, status, modelName(choice), prompt.version, audit.summary, row.version, row.card]
			);
			if (!rowCount) throw new Error("內容或審核狀態已更新，請重新查核");
			results.push({ id: row.id, title: row.title, status, summary: audit.summary, flagged: flaggedCount(audit) });
			report(`${status === "approved" ? "✓" : status === "rejected" ? "✗" : "△"} 卡片 ${row.id} ${status}：${row.title}（${flaggedCount(audit)} 項有問題）`);
		} catch (error) {
			results.push({ id: row.id, title: row.title, status: "error", summary: String(error) });
			report(`! 卡片 ${row.id}：${String(error)}`);
		}
	}
	return results;
}
