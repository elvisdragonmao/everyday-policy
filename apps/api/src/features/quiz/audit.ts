/**
 * The independent audit of written 每日一政策 questions (prompts/quiz-audit.md); see features/audit/audit.ts
 * for the verdicts. A revision_required question gets the findings as feedback on the next
 * `quiz generate --id`; a rejected one is rejected.
 */
import type { Pool } from "pg";
import { readPrompt } from "../ai/prompts.js";
import { choiceFor } from "../ai/settings.js";
import { flaggedCount, modelName, runAudit, type AuditStatus } from "../audit/audit.js";

export type AuditResult = { id: string; scenario: string; status: AuditStatus | "error"; summary?: string; flagged?: number };

/** Audit written questions waiting for review: the given IDs, or up to `limit` not audited since they were written. */
export async function auditQuestions(db: Pool, options: { ids?: string[]; limit: number; report?: (message: string) => void }): Promise<AuditResult[]> {
	const report = options.report ?? (() => {});
	const [prompt, choice] = await Promise.all([readPrompt("quiz-audit.md"), choiceFor(db, "generation")]);
	const { rows } = await db.query<{ id: string; version: string; question: Record<string, unknown>; scenario: string; policy: Record<string, unknown> }>(
		`SELECT q.id::text, q.updated_at::text AS version, q.content_json AS question, COALESCE(q.content_json->>'scenario', '') AS scenario,
			jsonb_build_object('id', p.id::text, 'name', p.name, 'agency', p.agency, 'measureType', p.measure_type,
				'channel', (SELECT pr.channel FROM policy_remedy pr WHERE pr.policy_id = p.id)) AS policy
		FROM quiz_question q JOIN policy p ON p.id = q.policy_id
		WHERE q.content_json IS NOT NULL AND ${options.ids ? "q.id = ANY($2::bigint[])" : "q.status = 'pending_review' AND q.audit_status IS NULL"}
		ORDER BY q.id LIMIT $1`,
		options.ids ? [options.limit, options.ids] : [options.limit]
	);
	report(`這次查核 ${rows.length} 題`);
	const results: AuditResult[] = [];
	for (const row of rows) {
		try {
			const { audit, status } = await runAudit(db, choice, prompt.text, "要查核的題目", { question: row.question, policy: row.policy }, "quiz-audit");
			const { rowCount } = await db.query(
				`UPDATE quiz_question SET audit = $2, audit_status = $3, audit_model = $4, audit_prompt = $5, audited_at = now(), updated_at = now(),
					status = CASE WHEN $3 = 'rejected' THEN 'rejected' ELSE status END,
					rejection_reason = CASE WHEN $3 = 'rejected' THEN '查核退回：' || $6 ELSE rejection_reason END
				WHERE id = $1 AND updated_at = $7::timestamptz AND content_json = $8::jsonb`,
				[row.id, audit, status, modelName(choice), prompt.version, audit.summary, row.version, row.question]
			);
			if (!rowCount) throw new Error("內容或審核狀態已更新，請重新查核");
			results.push({ id: row.id, scenario: row.scenario, status, summary: audit.summary, flagged: flaggedCount(audit) });
			report(`${status === "approved" ? "✓" : status === "rejected" ? "✗" : "△"} 題目 ${row.id} ${status}：${row.scenario}（${flaggedCount(audit)} 項有問題）`);
		} catch (error) {
			results.push({ id: row.id, scenario: row.scenario, status: "error", summary: String(error) });
			report(`! 題目 ${row.id}：${String(error)}`);
		}
	}
	return results;
}
