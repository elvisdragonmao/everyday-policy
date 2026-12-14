/**
 * 每日一政策 (daily policy question), offline, in three steps that each leave a quiz_question row behind:
 *
 * 1. select (code): policies with enough official evidence (current law articles, or enough text in their
 *    own official documents), the curated remedies (policy_remedy) first, never names in `excludeNames`
 *    (prompts/quiz.json), least-used (life domain, type group) first. Each selected policy gets a candidate row.
 * 2. generate (model with the policy tools): the policy and its evidence go in, a scenario question with
 *    one feedback card per option comes out (prompts/quiz-question.md). The model may turn a policy down
 *    when the data is too thin or no everyday scenario fits.
 * 3. check (code, checks.ts) and assemble: names, links and sources come from the database. A question
 *    with errors is sent back once, then rejected; a clean one waits for review.
 *
 * Only approved questions are served (routes.ts). `pnpm policy quiz …` (policy-cli.ts) runs every step.
 */
import { lifeDomains, policyStatuses, quizTypes, type QuizType } from "@everyday-policy/contracts";
import type { Pool } from "pg";
import { modelErrors, type ApiModels } from "../../validation.js";
import { runNative } from "../ai/native.js";
import { readPrompt, readPromptJson } from "../ai/prompts.js";
import { choiceFor, type AiChoice } from "../ai/settings.js";
import { revisionFeedback, type Audit } from "../audit/audit.js";
import { diversify } from "../cards/pipeline.js";
import { citable, punctuateAll } from "../pages/assemble.js";
import { jsonSchema } from "../pages/schema.js";
import { policyEvidence } from "../pages/tools.js";
import { checkQuestion, derivedStatus, lawsRepealed, optionLetters } from "./checks.js";
import { quizOutputSchema, quizSettingsSchema, type QuizOutput, type QuizSettings, type QuizStatus } from "./schema.js";

type Question = ApiModels["QuizQuestion"];
type Report = (message: string) => void;

const remedyType = "救濟管道";
const today = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
const escape = (term: string) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const modelName = (choice: { provider: string; model?: string }) => (choice.model ? `${choice.provider}:${choice.model}` : choice.provider);

/** Remedies and policies with law articles are concrete rules (types A, B); other programmes suit trade-offs and roles (C, D). */
export type TypeHint = "AB" | "CD";
const typeGroup = (type: string): TypeHint => (type === "A" || type === "B" ? "AB" : "CD");

export function readQuizSettings(): Promise<QuizSettings> {
	return readPromptJson("quiz.json", quizSettingsSchema);
}

function quizPrompt() {
	return readPrompt("quiz-question.md", { lifeDomains: lifeDomains.join("、"), policyStatuses: policyStatuses.join("、") });
}

function countBy<T>(items: T[], key: (item: T) => string) {
	const counts: Record<string, number> = {};
	for (const item of items) counts[key(item)] = (counts[key(item)] ?? 0) + 1;
	return counts;
}

type Recent = { scenario: string; titles: string[]; lifeDomain: string; questionType: string; policyId: string };

/** Written questions from the last `days` days, for 「與近期題目不重複」 and the category counts. A question being written again is left out (`exclude`). */
async function recentQuestions(db: Pool, days: number, exclude: string[] = []): Promise<Recent[]> {
	const { rows } = await db.query<Recent>(
		`SELECT COALESCE(content_json->>'scenario', '') AS scenario,
			ARRAY(SELECT o->'feedback'->>'title' FROM jsonb_array_elements(COALESCE(content_json->'options', '[]')) o) AS titles,
			COALESCE(life_domain, '') AS "lifeDomain", COALESCE(question_type, '') AS "questionType", policy_id::text AS "policyId"
		FROM quiz_question WHERE status IN ('pending_review', 'approved') AND updated_at > now() - make_interval(days => $1)
			AND NOT (id = ANY($2::bigint[]))
		ORDER BY updated_at DESC LIMIT 60`,
		[days, exclude]
	);
	return rows;
}

/** Why a policy was picked; kept in quiz_question.selection. */
export type Selection = { name: string; own: number; ownChars: number; laws: number; remedy: boolean; domains: string[]; typeHint: TypeHint };
export type Selected = Selection & { policyId: string };

/** Order selected policies or candidates so the least-used (life domain, type group) goes first. Policies without a known domain count as one group. */
export function spread<T extends { domains: string[]; typeHint: TypeHint }>(items: T[], recent: { lifeDomain: string; questionType: string }[]): T[] {
	return diversify(
		items.map(item => ({ item, lifeDomain: item.domains[0] ?? "", crisisType: item.typeHint })),
		recent.map(item => ({ lifeDomain: item.lifeDomain, crisisType: typeGroup(item.questionType) }))
	).map(entry => entry.item);
}

/**
 * Step 1: policies not used yet that are remedies, rest on current law articles, or have at least
 * `minOwnChars` characters in their own official documents; best evidence first, then spread over categories. With `policyIds`, exactly those
 * policies (if none of their questions is in play), without the evidence and name filters. Unless `dryRun`,
 * each gets a candidate row.
 */
export async function selectPolicies(db: Pool, settings: QuizSettings, options: { limit: number; policyIds?: string[]; dryRun?: boolean }): Promise<Selected[]> {
	const chosen = options.policyIds?.length ? options.policyIds : null;
	const exclude = settings.selection.excludeNames;
	const { rows } = await db.query<Selected>(
		`WITH counted AS (
			SELECT p.id, p.name, pr.domains, own.count AS own, own.chars AS "ownChars",
				(SELECT count(*) FROM policy_law pl JOIN law l ON l.id = pl.law_id
					WHERE pl.policy_id = p.id AND l.moj_pcode IS NOT NULL AND NOT l.abandoned AND cardinality(pl.articles) > 0)::int AS laws
			FROM policy p LEFT JOIN policy_remedy pr ON pr.policy_id = p.id
			CROSS JOIN LATERAL (
				SELECT count(*)::int AS count, COALESCE(sum(length(r.raw_text)), 0)::int AS chars
				FROM policy_source ps JOIN source s ON s.id = ps.source_id LEFT JOIN raw_document r ON r.id = s.raw_document_id
				WHERE ps.policy_id = p.id AND ps.found_by NOT IN ('similarity', 'llm') AND s.is_official AND COALESCE(s.link, r.url) ~* '^https?://'
			) own
			WHERE CASE WHEN $1::bigint[] IS NOT NULL
				THEN p.id = ANY($1::bigint[]) AND NOT EXISTS (SELECT 1 FROM quiz_question q WHERE q.policy_id = p.id AND q.status <> 'rejected')
				ELSE NOT EXISTS (SELECT 1 FROM quiz_question q WHERE q.policy_id = p.id) AND NOT (p.name ~ $2) END
		)
		SELECT id::text AS "policyId", name, own, "ownChars", laws, domains IS NOT NULL AS remedy, COALESCE(domains, '{}') AS domains,
			CASE WHEN domains IS NOT NULL OR laws > 0 THEN 'AB' ELSE 'CD' END AS "typeHint"
		FROM counted WHERE $1::bigint[] IS NOT NULL OR domains IS NOT NULL OR laws > 0 OR "ownChars" >= $3
		ORDER BY (domains IS NOT NULL) DESC, laws DESC, "ownChars" DESC, id LIMIT $4`,
		[chosen, exclude.length ? exclude.map(escape).join("|") : "(?!)", settings.selection.minOwnChars, chosen ? chosen.length : options.limit * 5]
	);
	const picked = spread(rows, await recentQuestions(db, settings.recentDays)).slice(0, options.limit);
	if (options.dryRun) return picked;
	for (const { policyId, ...selection } of picked) {
		await db.query(
			`INSERT INTO quiz_question (policy_id, status, selection) VALUES ($1, 'candidate', $2)
			ON CONFLICT (policy_id) WHERE status <> 'rejected' DO NOTHING`,
			[policyId, selection]
		);
	}
	return picked;
}

type Candidate = {
	id: string;
	policyId: string;
	selection: Selection;
	/** The last audit, when it returned the question for revision: its findings go to the question step. */
	revision: Audit | null;
};

async function candidates(db: Pool, ids?: string[]): Promise<Candidate[]> {
	const { rows } = await db.query<Candidate>(
		`SELECT id::text, policy_id::text AS "policyId", selection, CASE WHEN audit_status = 'revision_required' THEN audit END AS revision FROM quiz_question
		WHERE ${ids ? "id = ANY($1::bigint[])" : "status = 'candidate'"} ORDER BY id`,
		ids ? [ids] : []
	);
	return rows;
}

export type GenerateResult = { id: string; title: string; status: QuizStatus | "error"; reason?: string; issues?: string[] };

/** Steps 2–3 for up to `limit` candidates (or the given question IDs, to write them again). */
export async function generateQuestions(db: Pool, options: { limit: number; ids?: string[]; report?: Report }): Promise<GenerateResult[]> {
	const report = options.report ?? (() => {});
	const [settings, prompt, choice] = await Promise.all([readQuizSettings(), quizPrompt(), choiceFor(db, "generation")]);
	const recent = await recentQuestions(db, settings.recentDays, options.ids);
	const picked = spread(
		(await candidates(db, options.ids)).map(candidate => ({ ...candidate, domains: candidate.selection.domains, typeHint: candidate.selection.typeHint })),
		recent
	).slice(0, options.limit);
	report(`這次寫 ${picked.length} 題`);
	const results: GenerateResult[] = [];
	for (const candidate of picked) {
		try {
			const result = await generateOne(db, candidate, { settings, prompt, choice });
			results.push(result);
			report(`${result.status === "pending_review" ? "✓" : "✗"} 題目 ${candidate.id}：${result.title}${result.reason ? `（${result.reason}）` : ""}`);
		} catch (error) {
			results.push({ id: candidate.id, title: candidate.selection.name, status: "error", reason: String(error) });
			report(`! 題目 ${candidate.id}：${String(error)}`);
		}
	}
	return results;
}

type PolicyFacts = {
	name: string;
	agency: string | null;
	measureType: string | null;
	summary: string | null;
	remedy: { summary: string; channel: string; domains: string[] } | null;
	laws: { name: string; abandoned: boolean; amended: string | null }[];
};

/** The policy row, its remedy entry and every linked law (repealed ones too), for the input and derivedStatus(). */
async function policyFacts(db: Pool, id: string): Promise<PolicyFacts> {
	const { rows } = await db.query<PolicyFacts>(
		`SELECT p.name, p.agency, p.measure_type AS "measureType", COALESCE(p.full_summary, p.short_summary) AS summary,
			(SELECT jsonb_build_object('summary', pr.summary, 'channel', pr.channel, 'domains', pr.domains) FROM policy_remedy pr WHERE pr.policy_id = p.id) AS remedy,
			COALESCE((SELECT jsonb_agg(DISTINCT jsonb_build_object('name', l.name, 'abandoned', l.abandoned, 'amended', l.last_amended))
				FROM policy_law pl JOIN law l ON l.id = pl.law_id WHERE pl.policy_id = p.id AND l.moj_pcode IS NOT NULL), '[]') AS laws
		FROM policy p WHERE p.id = $1`,
		[id]
	);
	if (!rows[0]) throw new Error(`No policy ${id}`);
	return rows[0];
}

type Shared = { settings: QuizSettings; prompt: { text: string; version: string }; choice: AiChoice };

async function generateOne(db: Pool, candidate: Candidate, shared: Shared): Promise<GenerateResult> {
	const { settings, prompt, choice } = shared;
	const recent = await recentQuestions(db, settings.recentDays, [candidate.id]);
	const [facts, evidence] = await Promise.all([policyFacts(db, candidate.policyId), policyEvidence(db, candidate.policyId)]);
	const derived = derivedStatus(facts);
	const input = {
		today: today(),
		policy: {
			id: candidate.policyId,
			name: facts.name,
			agency: facts.agency,
			measureType: facts.measureType,
			summary: facts.summary && facts.summary.length > 1500 ? facts.summary.slice(0, 1500) + "…" : facts.summary,
			remedy: facts.remedy
		},
		evidence,
		status: { derived, lawsRepealed: lawsRepealed(facts), laws: facts.laws },
		typeHint: candidate.selection.typeHint === "AB" ? ["A", "B"] : ["C", "D"],
		recentQuestions: {
			questions: recent.map(({ scenario, titles, lifeDomain, questionType }) => ({ scenario, titles, lifeDomain, questionType })),
			domainCounts: countBy(recent, item => item.lifeDomain),
			typeCounts: countBy(recent, item => item.questionType)
		},
		illustrations: settings.illustrations.items.map(({ key, label }) => ({ key, label }))
	};
	const save = (saved: Omit<Saved, "model" | "prompt">) => saveQuestion(db, candidate.id, { ...saved, model: modelName(choice), prompt: prompt.version });
	let feedback = candidate.revision ? `\n\n## 查核意見\n上一版題目經獨立查核，需要修正以下問題。只能使用現有資料修正，不得補上查無依據的內容：\n${revisionFeedback(candidate.revision)}` : "";
	for (let attempt = 1; attempt <= 2; attempt++) {
		const output = await runNative(choice.provider, prompt.text + "\n\n## 這一題的資料\n" + JSON.stringify(input) + feedback, {
			model: choice.model,
			effort: choice.effort,
			schema: jsonSchema(quizOutputSchema),
			tools: true,
			timeoutMs: 8 * 60_000,
			trace: "quiz-question"
		});
		const parsed = quizOutputSchema.safeParse(output);
		if (!parsed.success) throw new Error(`question does not match the schema: ${parsed.error.issues[0]?.message ?? "invalid"}`);
		const question = punctuateAll(parsed.data);
		if (question.status === "rejected") {
			const reason = question.rejectionReason || "資料不足以寫成生活情境題";
			await save({ status: "rejected", reason });
			return { id: candidate.id, title: facts.name, status: "rejected", reason };
		}
		const check = checkQuestion(question, { ...(await checkContext(db, question, candidate.policyId, settings, recent)), derivedStatus: derived, lawsRepealed: lawsRepealed(facts) });
		if (check.errors.length && attempt === 1) {
			feedback = `\n\n## 上一版的問題\n上一版題目有以下問題，請修正後重新輸出整題：\n${check.errors.map(error => `- ${error}`).join("\n")}`;
			continue;
		}
		if (check.errors.length) {
			await save({ status: "rejected", reason: "自動檢查未通過", issues: check.errors });
			return { id: candidate.id, title: question.scenario, status: "rejected", reason: "自動檢查未通過", issues: check.errors };
		}
		const content = await assembleQuestion(db, candidate, check.output, settings);
		await save({
			status: "pending_review",
			content,
			issues: check.warnings,
			citedIds: [...new Set([...check.output.statusCitedIds, ...check.output.options.flatMap(option => option.feedback.citedIds)])],
			policyIds: [candidate.policyId, ...new Set(content.options.flatMap(option => option.feedback.relatedPolicies.map(policy => policy.id)))]
		});
		return { id: candidate.id, title: question.scenario, status: "pending_review", issues: check.warnings };
	}
	throw new Error("unreachable");
}

async function checkContext(db: Pool, question: QuizOutput, policyId: string, settings: QuizSettings, recent: Recent[]) {
	const related = [...new Set(question.options.flatMap(option => option.feedback.relatedPolicyIds))];
	const { rows } = await db.query<{ id: string }>("SELECT id::text FROM policy WHERE id = ANY($1::bigint[]) AND id <> $2", [related, policyId]);
	const cited = [...new Set([...question.statusCitedIds, ...question.options.flatMap(option => option.feedback.citedIds)])];
	return {
		policies: new Set(rows.map(row => row.id)),
		citable: new Set((await citable(db, cited)).keys()),
		illustrations: new Set(settings.illustrations.items.map(item => item.key)),
		bannedTitles: settings.bannedTitles,
		recent
	};
}

type PolicyRow = { id: string; name: string; agency: string | null; url: string | null; hasPage: boolean };

/** The question as served: names, links and sources from the database; the model's words for the rest. */
export async function assembleQuestion(db: Pool, candidate: Candidate, question: QuizOutput, settings: QuizSettings): Promise<Question> {
	const policyIds = [candidate.policyId, ...question.options.flatMap(option => option.feedback.relatedPolicyIds)];
	const [{ rows }, documents] = await Promise.all([
		db.query<PolicyRow>(
			`SELECT p.id::text, p.name, p.agency, p.url, EXISTS (SELECT 1 FROM generated_page g WHERE g.policy_id = p.id) AS "hasPage"
			FROM policy p WHERE p.id = ANY($1::bigint[])`,
			[[...new Set(policyIds)]]
		),
		citable(db, [...new Set([...question.statusCitedIds, ...question.options.flatMap(option => option.feedback.citedIds)])])
	]);
	const policies = new Map(rows.map(row => [row.id, row]));
	const policy = (id: string): ApiModels["QuizPolicy"] => {
		const row = policies.get(id)!;
		return {
			id: row.id,
			name: row.name,
			...(row.agency ? { agency: row.agency } : {}),
			...(row.url && /^https?:\/\//.test(row.url) ? { url: row.url } : {}),
			hasPage: row.hasPage
		};
	};
	const picture = (key: string): ApiModels["QuizIllustration"] => {
		const item = settings.illustrations.items.find(entry => entry.key === key)!;
		return { key, label: item.label, prompt: `${settings.illustrations.style} Object: ${item.object}.` };
	};
	const asOf = today();
	const content: Question = {
		schemaVersion: 1,
		id: `quiz-${candidate.id}`,
		asOf,
		policy: policy(candidate.policyId),
		category: {
			lifeDomain: question.lifeDomain,
			secondaryDomains: question.secondaryDomains.filter(domain => domain !== question.lifeDomain),
			questionType: question.questionType as QuizType,
			questionTypeLabel: quizTypes[question.questionType as QuizType]
		},
		policyStatus: { status: question.policyStatus, note: question.statusNote, asOf, sources: question.statusCitedIds.map(id => documents.get(id)!) },
		scenario: question.scenario,
		question: question.question,
		options: question.options.map((option, index) => ({
			optionId: optionLetters[index]!,
			text: option.text,
			feedback: {
				title: option.feedback.title,
				policyExplanation: option.feedback.policyExplanation,
				everydayRelevance: option.feedback.everydayRelevance,
				suggestedActionOrTradeoff: option.feedback.suggestedActionOrTradeoff,
				illustration: picture(option.feedback.illustration),
				relatedPolicies: [...new Set(option.feedback.relatedPolicyIds)].map(policy),
				sources: option.feedback.citedIds.map(id => documents.get(id)!)
			}
		})),
		hasCorrectAnswer: question.hasCorrectAnswer,
		...(question.hasCorrectAnswer ? { correctOptionId: question.correctOptionId } : {})
	};
	const errors = modelErrors("QuizQuestion", content, 5);
	if (errors.length) throw new Error(`assembled question does not match QuizQuestion: ${errors.join("; ")}`);
	return content;
}

type Saved = { status: QuizStatus; reason?: string; content?: Question; issues?: string[]; citedIds?: string[]; policyIds?: string[]; model: string; prompt: string };

async function saveQuestion(db: Pool, id: string, saved: Saved) {
	const content = saved.content;
	await db.query(
		`UPDATE quiz_question SET status = $2, rejection_reason = $3, content_json = $4, issues = $5, cited_ids = $6, policy_ids = $7::bigint[],
			life_domain = $8, question_type = $9, policy_status = $10, status_as_of = $11, model = $12, prompt = $13, updated_at = now(), reviewed_at = NULL,
			audit = NULL, audit_status = NULL, audit_model = NULL, audit_prompt = NULL, audited_at = NULL
		WHERE id = $1`,
		[
			id,
			saved.status,
			saved.reason ?? null,
			content ?? null,
			saved.issues ?? [],
			saved.citedIds ?? [],
			saved.policyIds ?? [],
			content?.category.lifeDomain ?? null,
			content?.category.questionType ?? null,
			content?.policyStatus.status ?? null,
			content?.policyStatus.asOf ?? null,
			saved.model,
			saved.prompt
		]
	);
}

export type QuestionRow = {
	id: string;
	status: QuizStatus;
	auditStatus: string | null;
	lifeDomain: string | null;
	questionType: string | null;
	policyStatus: string | null;
	policy: string;
	scenario: string;
	issues: string[];
	reason: string | null;
	updatedAt: string;
};

/** For review: questions by status, newest change first. */
export async function listQuestions(db: Pool, status?: QuizStatus): Promise<QuestionRow[]> {
	const { rows } = await db.query<QuestionRow>(
		`SELECT q.id::text, q.status, q.audit_status AS "auditStatus", q.life_domain AS "lifeDomain", q.question_type AS "questionType", q.policy_status AS "policyStatus",
			p.name AS policy, COALESCE(q.content_json->>'scenario', '') AS scenario, q.issues, q.rejection_reason AS reason,
			to_char(q.updated_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD HH24:MI') AS "updatedAt"
		FROM quiz_question q JOIN policy p ON p.id = q.policy_id
		WHERE $1::text IS NULL OR q.status = $1 ORDER BY q.updated_at DESC, q.id DESC LIMIT 200`,
		[status ?? null]
	);
	return rows;
}

/** Everything about one question: why it was selected, the question and what the checks said. */
export async function showQuestion(db: Pool, id: string) {
	const { rows } = await db.query(
		`SELECT q.id::text, q.status, q.policy_id::text AS "policyId", p.name AS "policyName", q.selection, q.policy_status AS "policyStatus",
			q.status_as_of::text AS "statusAsOf", q.content_json AS question, q.issues, q.rejection_reason AS reason, q.model, q.prompt,
			q.audit_status AS "auditStatus", q.audit, q.audit_model AS "auditModel", q.audit_prompt AS "auditPrompt"
		FROM quiz_question q JOIN policy p ON p.id = q.policy_id WHERE q.id = $1`,
		[id]
	);
	return rows[0];
}

/** A reviewer's decision. Only a question waiting for review can be approved; any written question can be turned down. */
export async function reviewQuestion(db: Pool, id: string, decision: { approve: true } | { approve: false; reason: string }) {
	const { rowCount } = decision.approve
		? await db.query(
				"UPDATE quiz_question SET status = 'approved', reviewed_at = now(), updated_at = now() WHERE id = $1 AND status = 'pending_review' AND audit_status IN ('approved', 'pending_review')",
				[id]
			)
		: await db.query("UPDATE quiz_question SET status = 'rejected', rejection_reason = $2, reviewed_at = now(), updated_at = now() WHERE id = $1 AND content_json IS NOT NULL", [
				id,
				`審核退回：${decision.reason}`
			]);
	return (rowCount ?? 0) > 0;
}

/** 每日一政策: the approved questions take turns, one per day in Taiwan time. */
export async function todaysQuestion(db: Pool, now = Date.now()): Promise<Question | undefined> {
	const { rows } = await db.query<{ content: Question }>("SELECT content_json AS content FROM quiz_question WHERE status = 'approved' ORDER BY reviewed_at, id");
	if (!rows.length) return;
	const day = Math.floor((now + 8 * 3600_000) / 86_400_000);
	return rows[day % rows.length]!.content;
}

/** An approved question by its public ID (quiz-<n>). */
export async function approvedQuestion(db: Pool, publicId: string): Promise<Question | undefined> {
	const match = /^quiz-([1-9]\d{0,18})$/.exec(publicId);
	if (!match) return;
	const { rows } = await db.query<{ content: Question }>("SELECT content_json AS content FROM quiz_question WHERE id = $1 AND status = 'approved'", [match[1]]);
	return rows[0]?.content;
}
