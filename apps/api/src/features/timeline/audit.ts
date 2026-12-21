/**
 * The independent audit of written 政策時光機 cards (prompts/timeline-audit.md); see features/audit/audit.ts
 * for the verdicts. The auditor gets the law's history text, so it can check every date and event itself.
 */
import type { Pool } from "pg";
import { readPrompt } from "../ai/prompts.js";
import { choiceFor } from "../ai/settings.js";
import { flaggedCount, modelName, runAudit, type AuditStatus } from "../audit/audit.js";
import { historyEntries } from "./history.js";

type Cited = { sources?: { id: string }[] };

/**
 * Every law the card cites, with its history and articles. The search tools return only current laws, so
 * without this the auditor could not check a predecessor regulation the card cites (已廢止).
 */
async function citedLaws(db: Pool, card: Record<string, unknown>) {
	const story = (card.story ?? {}) as Record<string, Cited>;
	const policy = (card.policy ?? {}) as { statusSources?: { id: string }[] };
	const ids = [...Object.values(story).flatMap(part => part?.sources ?? []), ...(policy.statusSources ?? [])]
		.map(source => source.id)
		.filter(id => id.startsWith("law-"))
		.map(id => id.slice(4));
	if (!ids.length) return [];
	const { rows } = await db.query<{ id: string; name: string; abandoned: boolean; history: string; articles: { no: string; text: string }[] }>(
		`SELECT 'law-' || l.id AS id, l.name, l.abandoned,
			COALESCE((SELECT r.raw_json->>'LawHistories' FROM raw_document r
				WHERE r.source_name = '全國法規資料庫' AND r.raw_json->>'LawURL' ILIKE '%pcode=' || l.moj_pcode ORDER BY r.id DESC LIMIT 1), '') AS history,
			COALESCE((SELECT jsonb_agg(jsonb_build_object('no', a.article_no, 'text', left(a.text, 400)) ORDER BY a.id)
				FROM (SELECT * FROM law_article a WHERE a.law_id = l.id ORDER BY a.id LIMIT 15) a), '[]') AS articles
		FROM law l WHERE l.id = ANY($1::bigint[])`,
		[[...new Set(ids)]]
	);
	return rows.map(row => ({ ...row, history: historyEntries(row.history) }));
}

export type AuditResult = { id: string; title: string; status: AuditStatus | "error"; summary?: string; flagged?: number };

/** Audit written cards waiting for review: the given IDs, or up to `limit` not audited since they were written. */
export async function auditCards(db: Pool, options: { ids?: string[]; limit: number; report?: (message: string) => void }): Promise<AuditResult[]> {
	const report = options.report ?? (() => {});
	const [prompt, choice] = await Promise.all([readPrompt("timeline-audit.md"), choiceFor(db, "generation")]);
	const { rows } = await db.query<{ id: string; version: string; card: Record<string, unknown>; title: string; law: Record<string, unknown>; history: string }>(
		`SELECT t.id::text, t.updated_at::text AS version, t.content_json AS card, COALESCE(t.content_json->'home'->>'title', '') AS title,
			jsonb_build_object('id', 'law-' || l.id, 'name', l.name, 'abandoned', l.abandoned, 'lastAmended', l.last_amended) AS law,
			COALESCE((SELECT r.raw_json->>'LawHistories' FROM raw_document r
				WHERE r.source_name = '全國法規資料庫' AND r.raw_json->>'LawURL' ILIKE '%pcode=' || l.moj_pcode ORDER BY r.id DESC LIMIT 1), '') AS history
		FROM timeline_card t JOIN law l ON l.id = t.law_id
		WHERE t.content_json IS NOT NULL AND ${options.ids ? "t.id = ANY($2::bigint[])" : "t.status = 'pending_review' AND t.audit_status IS NULL"}
		ORDER BY t.id LIMIT $1`,
		options.ids ? [options.limit, options.ids] : [options.limit]
	);
	report(`這次查核 ${rows.length} 張卡片`);
	const results: AuditResult[] = [];
	for (const row of rows) {
		try {
			const input = { card: row.card, law: row.law, history: historyEntries(row.history), citedLaws: await citedLaws(db, row.card) };
			const { audit, status } = await runAudit(db, choice, prompt.text, "要查核的卡片", input, "timeline-audit");
			const { rowCount } = await db.query(
				`UPDATE timeline_card SET audit = $2, audit_status = $3, audit_model = $4, audit_prompt = $5, audited_at = now(), updated_at = now(),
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
