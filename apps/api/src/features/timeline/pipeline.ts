/**
 * 政策時光機 (timeline cards), offline, like 人生慘局卡 and 每日一政策:
 *
 * 1. select (code): remedies from the catalog whose law has a history (全國法規資料庫 LawHistories, kept in
 *    raw_document), one law per card, laws not used by another card first.
 * 2. generate (model with the policy tools, prompts/timeline-card.md): pick one dated event in the law's
 *    history and write home, before / the change / now and the policy's status.
 * 3. check (checks.ts): every date must be one the history or a cited official document states, sections
 *    must cite official sources, an abolished law is never 現行. Errors go back to the model once.
 * 4. audit (audit.ts), then a person approves. Only approved cards are served (routes.ts).
 */
import type { Pool } from "pg";
import type { ApiModels } from "../../validation.js";
import { runNative } from "../ai/native.js";
import { readPrompt, readPromptJson } from "../ai/prompts.js";
import { choiceFor, type AiChoice } from "../ai/settings.js";
import { modelName, revisionFeedback, type Audit } from "../audit/audit.js";
import { citable, punctuateAll } from "../pages/assemble.js";
import { jsonSchema } from "../pages/schema.js";
import { checkTimeline } from "./checks.js";
import { corroboratingDates, historyEntries, type HistoryEntry } from "./history.js";
import { timelineOutputSchema, timelineSettingsSchema, type TimelineCardStatus, type TimelineOutput, type TimelineSettings } from "./schema.js";

type Card = ApiModels["TimelineCard"];
type Report = (message: string) => void;

const today = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);

export function readTimelineSettings(): Promise<TimelineSettings> {
	return readPromptJson("timeline.json", timelineSettingsSchema);
}

type LawRow = { id: string; name: string; pcode: string; abandoned: boolean; lastAmended: string | null; history: string };

/** The law with its LawHistories text, from the raw 全國法規資料庫 record. */
async function lawWithHistory(db: Pool, lawId: string): Promise<LawRow> {
	const { rows } = await db.query<LawRow>(
		`SELECT l.id::text, l.name, l.moj_pcode AS pcode, l.abandoned, l.last_amended::text AS "lastAmended",
			COALESCE((SELECT r.raw_json->>'LawHistories' FROM raw_document r
				WHERE r.source_name = '全國法規資料庫' AND r.raw_json->>'LawURL' ILIKE '%pcode=' || l.moj_pcode ORDER BY r.id DESC LIMIT 1), '') AS history
		FROM law l WHERE l.id = $1`,
		[lawId]
	);
	if (!rows[0]) throw new Error(`No law ${lawId}`);
	return rows[0];
}

export type Selected = { policyId: string; lawId: string; name: string; law: string };

/**
 * Step 1: remedies whose law has a history and no card in play yet, one per law (laws used by no card
 * first). With `policyIds`, exactly those policies.
 */
export async function selectPolicies(db: Pool, options: { limit: number; policyIds?: string[]; dryRun?: boolean }): Promise<Selected[]> {
	const { rows } = await db.query<Selected & { used: boolean }>(
		`SELECT DISTINCT ON (pl.law_id) p.id::text AS "policyId", pl.law_id::text AS "lawId", p.name, l.name AS law,
			EXISTS (SELECT 1 FROM timeline_card t WHERE t.law_id = pl.law_id AND t.status <> 'rejected') AS used
		FROM policy_remedy pr JOIN policy p ON p.id = pr.policy_id
		JOIN policy_law pl ON pl.policy_id = p.id AND pl.relation = 'reference'
		JOIN law l ON l.id = pl.law_id AND l.moj_pcode IS NOT NULL
		WHERE NOT EXISTS (SELECT 1 FROM timeline_card t WHERE t.policy_id = p.id AND t.status <> 'rejected')
			AND ($1::bigint[] IS NULL OR p.id = ANY($1::bigint[]))
		ORDER BY pl.law_id, p.id`,
		[options.policyIds ?? null]
	);
	const picked: Selected[] = [];
	for (const row of rows.sort((a, b) => Number(a.used) - Number(b.used) || Number(a.policyId) - Number(b.policyId))) {
		if (picked.length >= options.limit) break;
		const law = await lawWithHistory(db, row.lawId);
		if (!historyEntries(law.history).length) continue;
		picked.push({ policyId: row.policyId, lawId: row.lawId, name: row.name, law: row.law });
	}
	if (options.dryRun) return picked;
	for (const item of picked) {
		await db.query(
			`INSERT INTO timeline_card (policy_id, law_id, status, selection) VALUES ($1, $2, 'candidate', $3)
			ON CONFLICT (policy_id) WHERE status <> 'rejected' DO NOTHING`,
			[item.policyId, item.lawId, { name: item.name, law: item.law }]
		);
	}
	return picked;
}

type Candidate = { id: string; policyId: string; lawId: string; revision: Audit | null };
type Recent = { title: string; event: string };

async function recentCards(db: Pool, days: number, exclude: string[]): Promise<Recent[]> {
	const { rows } = await db.query<Recent>(
		`SELECT COALESCE(content_json->'home'->>'title', '') AS title, COALESCE(content_json->'event'->>'name', '') AS event
		FROM timeline_card WHERE content_json IS NOT NULL AND status IN ('pending_review', 'approved')
			AND updated_at > now() - make_interval(days => $1) AND NOT (id = ANY($2::bigint[]))`,
		[days, exclude]
	);
	return rows;
}

export type GenerateResult = { id: string; title: string; status: TimelineCardStatus | "error"; reason?: string; issues?: string[] };

/** Steps 2–3 for up to `limit` candidates (or the given card IDs, to write them again). */
export async function generateCards(db: Pool, options: { limit: number; ids?: string[]; report?: Report }): Promise<GenerateResult[]> {
	const report = options.report ?? (() => {});
	const [settings, prompt, choice] = await Promise.all([readTimelineSettings(), readPrompt("timeline-card.md"), choiceFor(db, "generation")]);
	const { rows } = await db.query<Candidate>(
		`SELECT id::text, policy_id::text AS "policyId", law_id::text AS "lawId", CASE WHEN audit_status = 'revision_required' THEN audit END AS revision
		FROM timeline_card WHERE ${options.ids ? "id = ANY($2::bigint[]) AND status <> 'rejected'" : "status = 'candidate'"} ORDER BY id LIMIT $1`,
		options.ids ? [options.limit, options.ids] : [options.limit]
	);
	report(`這次寫 ${rows.length} 張卡片`);
	const results: GenerateResult[] = [];
	for (const candidate of rows) {
		try {
			const result = await generateOne(db, candidate, { settings, prompt, choice });
			results.push(result);
			report(`${result.status === "pending_review" ? "✓" : "✗"} 卡片 ${candidate.id}：${result.title}${result.reason ? `（${result.reason}）` : ""}`);
		} catch (error) {
			results.push({ id: candidate.id, title: "", status: "error", reason: String(error) });
			report(`! 卡片 ${candidate.id}：${String(error)}`);
		}
	}
	return results;
}

type Shared = { settings: TimelineSettings; prompt: { text: string; version: string }; choice: AiChoice };

async function generateOne(db: Pool, candidate: Candidate, shared: Shared): Promise<GenerateResult> {
	const { settings, prompt, choice } = shared;
	const [law, policyRows, recent] = await Promise.all([
		lawWithHistory(db, candidate.lawId),
		db.query<{ name: string; agency: string | null; summary: string | null; channel: string | null }>(
			`SELECT p.name, p.agency, COALESCE(pr.summary, p.short_summary) AS summary, pr.channel FROM policy p LEFT JOIN policy_remedy pr ON pr.policy_id = p.id WHERE p.id = $1`,
			[candidate.policyId]
		),
		recentCards(db, settings.recentDays, [candidate.id])
	]);
	const history = historyEntries(law.history);
	const input = {
		today: today(),
		policy: { id: candidate.policyId, ...policyRows.rows[0] },
		law: { id: `law-${law.id}`, name: law.name, abandoned: law.abandoned, lastAmended: law.lastAmended },
		history,
		recentCards: recent,
		illustrations: settings.illustrations.items.map(({ key, label }) => ({ key, label }))
	};
	const save = (saved: Omit<Saved, "model" | "prompt">) => saveCard(db, candidate.id, { ...saved, model: modelName(choice), prompt: prompt.version });
	let feedback = candidate.revision ? `\n\n## 查核意見\n上一版卡片經獨立查核，需要修正以下問題。只能使用現有資料修正，不得補上查無依據的內容：\n${revisionFeedback(candidate.revision)}` : "";
	for (let attempt = 1; attempt <= 2; attempt++) {
		const output = await runNative(choice.provider, prompt.text + "\n\n## 這張卡片的資料\n" + JSON.stringify(input) + feedback, {
			model: choice.model,
			effort: choice.effort,
			schema: jsonSchema(timelineOutputSchema),
			tools: true,
			timeoutMs: 8 * 60_000,
			trace: "timeline-card"
		});
		const parsed = timelineOutputSchema.safeParse(output);
		if (!parsed.success) throw new Error(`card does not match the schema: ${parsed.error.issues[0]?.message ?? "invalid"}`);
		const card = punctuateAll(parsed.data);
		if (card.status === "rejected") {
			const reason = card.rejectionReason || "資料不足";
			await save({ status: "rejected", reason });
			return { id: candidate.id, title: law.name, status: "rejected", reason };
		}
		const check = checkTimeline(card, await checkContext(db, card, history, law, settings, recent));
		if (check.errors.length && attempt === 1) {
			feedback = `\n\n## 上一版的問題\n上一版卡片有以下問題，請修正後重新輸出整張卡片：\n${check.errors.map(error => `- ${error}`).join("\n")}`;
			continue;
		}
		if (check.errors.length) {
			await save({ status: "rejected", reason: "自動檢查未通過", issues: check.errors });
			return { id: candidate.id, title: card.home.title, status: "rejected", reason: "自動檢查未通過", issues: check.errors };
		}
		const content = await assembleCard(db, candidate, check.output, settings);
		await save({ status: "pending_review", content, issues: check.warnings });
		return { id: candidate.id, title: card.home.title, status: "pending_review", issues: check.warnings };
	}
	throw new Error("unreachable");
}

const citedIdsOf = (card: TimelineOutput) => [...new Set([...card.story.before.citedIds, ...card.story.change.citedIds, ...card.story.now.citedIds, ...card.policyStatus.citedIds])];

async function checkContext(db: Pool, card: TimelineOutput, history: HistoryEntry[], law: LawRow, settings: TimelineSettings, recent: Recent[]) {
	const cited = citedIdsOf(card);
	const [documents, policies, texts] = await Promise.all([
		citable(db, cited, { abandoned: true }),
		db.query<{ id: string }>("SELECT id::text FROM policy WHERE id = ANY($1::bigint[])", [card.relatedPolicies.map(item => item.policyId)]),
		db.query<{ text: string }>(`SELECT COALESCE(r.raw_text, '') AS text FROM source s JOIN raw_document r ON r.id = s.raw_document_id WHERE s.is_official AND s.id = ANY($1::bigint[])`, [
			card.story.change.citedIds.filter(id => /^\d+$/.test(id))
		])
	]);
	const entry = history.find(item => item.no === card.event.historyEntry);
	const documentDates = corroboratingDates(
		texts.rows.map(row => row.text),
		law.name,
		entry
	);
	return {
		history,
		documentDates,
		lawAbandoned: law.abandoned,
		policies: new Set(policies.rows.map(row => row.id)),
		citable: new Set(documents.keys()),
		illustrations: new Set(settings.illustrations.items.map(item => item.key)),
		recent
	};
}

/** The card as served: names, links and sources from the database; the model's words for the rest. */
async function assembleCard(db: Pool, candidate: Candidate, card: TimelineOutput, settings: TimelineSettings): Promise<Card> {
	const ids = [candidate.policyId, ...card.relatedPolicies.map(item => item.policyId)];
	const [documents, { rows }] = await Promise.all([
		citable(db, citedIdsOf(card), { abandoned: true }),
		db.query<{ id: string; name: string; agency: string | null; url: string | null; hasPage: boolean }>(
			`SELECT p.id::text, p.name, p.agency, p.url, EXISTS (SELECT 1 FROM generated_page g WHERE g.policy_id = p.id) AS "hasPage"
			FROM policy p WHERE p.id = ANY($1::bigint[])`,
			[ids]
		)
	]);
	const policies = new Map(rows.map(row => [row.id, row]));
	const main = policies.get(candidate.policyId)!;
	const sources = (citedIds: string[]) => citedIds.map(id => documents.get(id)!);
	const section = (part: TimelineOutput["story"]["before"]) => ({ text: part.text, sources: sources(part.citedIds) });
	const picture = settings.illustrations.items.find(item => item.key === card.home.illustration)!;
	const asOf = today();
	return {
		schemaVersion: 1,
		id: `timeline-${candidate.id}`,
		asOf,
		category: { lifeDomain: card.lifeDomain, secondaryTags: card.secondaryTags },
		event: {
			name: card.event.name,
			type: card.event.type,
			dates: { passed: card.event.passed || null, promulgated: card.event.promulgated || null, effective: card.event.effective || null, note: card.event.dateNote }
		},
		home: {
			title: card.home.title,
			summary: card.home.summary,
			illustration: { key: picture.key, label: picture.label, prompt: `${settings.illustrations.style} Object: ${picture.object}.` }
		},
		story: { eventTitle: card.story.eventTitle, before: section(card.story.before), change: section(card.story.change), now: section(card.story.now) },
		policy: {
			id: main.id,
			name: main.name,
			...(main.agency ? { agency: main.agency } : {}),
			...(main.url && /^https?:\/\//.test(main.url) ? { url: main.url } : {}),
			hasPage: main.hasPage,
			status: card.policyStatus.status,
			statusAsOf: asOf,
			statusNote: card.policyStatus.note,
			statusSources: sources(card.policyStatus.citedIds)
		},
		relatedPolicies: card.relatedPolicies.map(item => {
			const row = policies.get(item.policyId)!;
			return { id: row.id, name: row.name, relation: item.relation, hasPage: row.hasPage };
		})
	};
}

type Saved = { status: TimelineCardStatus; reason?: string; content?: Card; issues?: string[]; model: string; prompt: string };

async function saveCard(db: Pool, id: string, saved: Saved) {
	const content = saved.content;
	const cited = content ? [...new Set([content.story.before, content.story.change, content.story.now].flatMap(part => part.sources.map(source => source.id)))] : [];
	await db.query(
		`UPDATE timeline_card SET status = $2, rejection_reason = $3, content_json = $4, issues = $5, cited_ids = $6, policy_ids = $7::bigint[],
			model = $8, prompt = $9, updated_at = now(), reviewed_at = NULL,
			audit = NULL, audit_status = NULL, audit_model = NULL, audit_prompt = NULL, audited_at = NULL
		WHERE id = $1`,
		[
			id,
			saved.status,
			saved.reason ?? null,
			content ?? null,
			saved.issues ?? [],
			cited,
			content ? [content.policy.id, ...content.relatedPolicies.map(policy => policy.id)] : [],
			saved.model,
			saved.prompt
		]
	);
}

export type CardRow = { id: string; status: TimelineCardStatus; auditStatus: string | null; policy: string; law: string; title: string; issues: string[]; reason: string | null };

/** For review: cards by status, newest change first. */
export async function listCards(db: Pool, status?: TimelineCardStatus): Promise<CardRow[]> {
	const { rows } = await db.query<CardRow>(
		`SELECT t.id::text, t.status, t.audit_status AS "auditStatus", p.name AS policy, l.name AS law,
			COALESCE(t.content_json->'home'->>'title', '') AS title, t.issues, t.rejection_reason AS reason
		FROM timeline_card t JOIN policy p ON p.id = t.policy_id JOIN law l ON l.id = t.law_id
		WHERE $1::text IS NULL OR t.status = $1 ORDER BY t.updated_at DESC, t.id DESC LIMIT 200`,
		[status ?? null]
	);
	return rows;
}

/** Everything about one card: why it was selected, the card, what the checks and the audit said. */
export async function showCard(db: Pool, id: string) {
	const { rows } = await db.query(
		`SELECT t.id::text, t.status, p.name AS "policyName", l.name AS "lawName", t.selection, t.content_json AS card, t.issues,
			t.rejection_reason AS reason, t.model, t.prompt, t.audit_status AS "auditStatus", t.audit, t.audit_model AS "auditModel", t.audit_prompt AS "auditPrompt"
		FROM timeline_card t JOIN policy p ON p.id = t.policy_id JOIN law l ON l.id = t.law_id WHERE t.id = $1`,
		[id]
	);
	return rows[0];
}

/** A reviewer's decision. Only a card waiting for review can be approved; any written card can be turned down. */
export async function reviewCard(db: Pool, id: string, decision: { approve: true } | { approve: false; reason: string }) {
	const { rowCount } = decision.approve
		? await db.query(
				"UPDATE timeline_card SET status = 'approved', reviewed_at = now(), updated_at = now() WHERE id = $1 AND status = 'pending_review' AND audit_status IN ('approved', 'pending_review')",
				[id]
			)
		: await db.query("UPDATE timeline_card SET status = 'rejected', rejection_reason = $2, reviewed_at = now(), updated_at = now() WHERE id = $1 AND content_json IS NOT NULL", [
				id,
				`審核退回：${decision.reason}`
			]);
	return (rowCount ?? 0) > 0;
}

/** The approved cards take turns, one per day in Taiwan time. */
export async function todaysCard(db: Pool, now = Date.now()): Promise<Card | undefined> {
	const { rows } = await db.query<{ content: Card }>("SELECT content_json AS content FROM timeline_card WHERE status = 'approved' ORDER BY reviewed_at, id");
	if (!rows.length) return;
	return rows[Math.floor((now + 8 * 3600_000) / 86_400_000) % rows.length]!.content;
}

/** An approved card by its public ID (timeline-<n>). */
export async function approvedCard(db: Pool, publicId: string): Promise<Card | undefined> {
	const match = /^timeline-([1-9]\d{0,18})$/.exec(publicId);
	if (!match) return;
	const { rows } = await db.query<{ content: Card }>("SELECT content_json AS content FROM timeline_card WHERE id = $1 AND status = 'approved'", [match[1]]);
	return rows[0]?.content;
}
