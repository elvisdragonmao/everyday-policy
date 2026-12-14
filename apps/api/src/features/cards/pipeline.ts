/**
 * 人生慘局卡 (crisis cards), offline, in four steps that each leave a crisis_card row behind:
 *
 * 1. prefilter (code): news stories (三立 `setn`, 公視 `pts`) in the chosen sections whose text has a remedy keyword and whose
 *    headline names no death or violence (prompts/crisis-card.json).
 * 2. screen (model, no tools): is it a card, the facts with the quotes they came from, the two axes
 *    (prompts/crisis-screen.md). A quote that is not in the story drops its fact.
 * 3. generate (model with the policy tools): match remedies and write the card from the screening alone,
 *    never the story (prompts/crisis-card.md). Candidates are taken least-used category first.
 * 4. check (code, checks.ts) and assemble: names, links and sources come from the database. A card with
 *    errors is sent back once, then rejected; a clean card waits for review.
 *
 * Only approved cards are served (routes.ts). `pnpm policy cards …` (policy-cli.ts) runs every step.
 */
import { crisisTypes, lifeDomains, type CrisisType } from "@everyday-policy/contracts";
import type { Pool } from "pg";
import type { ApiModels } from "../../validation.js";
import { runNative } from "../ai/native.js";
import { readPrompt, readPromptJson } from "../ai/prompts.js";
import { choiceFor, type AiChoice } from "../ai/settings.js";
import { revisionFeedback, type Audit } from "../audit/audit.js";
import { citable, punctuateAll } from "../pages/assemble.js";
import { jsonSchema } from "../pages/schema.js";
import { checkCard, verifyFacts } from "./checks.js";
import { cardOutputSchema, cardSettingsSchema, screeningSchema, type CardOutput, type CardSettings, type CardStatus, type Screening } from "./schema.js";

type Card = ApiModels["CrisisCard"];
type Report = (message: string) => void;

/** The crawler sources that hold news stories (raw_document.source_name). */
const newsSources = ["setn", "pts"];
const adaptationNotice = "根據真實新聞情境改編";
const frontCta = "翻面，尋找政策解方";

export function readCardSettings(): Promise<CardSettings> {
	return readPromptJson("crisis-card.json", cardSettingsSchema);
}

function screenPrompt() {
	const types = Object.entries(crisisTypes)
		.map(([code, label]) => `- ${code}：${label}`)
		.join("\n");
	return readPrompt("crisis-screen.md", { lifeDomains: lifeDomains.join("、"), crisisTypes: types });
}

const escape = (term: string) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const today = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);

export type Story = { sourceId: string; newsId: string; title: string; url: string; publisher: string; date: string; section: string; body: string };

/**
 * Step 1: stories not looked at yet that pass the keyword prefilter, newest first. With `newsIds`, exactly
 * those stories (if not screened yet), without the keyword and section filters.
 */
export async function prefilter(db: Pool, settings: CardSettings, options: { since?: string; limit: number; newsIds?: string[] }): Promise<Story[]> {
	const { sections, keywords, exclude } = settings.prefilter;
	const chosen = options.newsIds?.length ? options.newsIds : null;
	const { rows } = await db.query<Story>(
		`SELECT s.id::text AS "sourceId", s.external_id AS "newsId", COALESCE(s.summary, '') AS title, s.link AS url,
			COALESCE(s.publisher, '') AS publisher, s.published_at::text AS date, s.meta->>'section' AS section, r.raw_text AS body
		FROM source s JOIN raw_document r ON r.id = s.raw_document_id
		WHERE r.source_name = ANY($1::text[]) AND s.link IS NOT NULL AND r.raw_text IS NOT NULL
			AND NOT EXISTS (SELECT 1 FROM crisis_card c WHERE c.source_id = s.id)
			AND ($3::date IS NULL OR s.published_at >= $3::date)
			AND CASE WHEN $7::text[] IS NOT NULL THEN s.external_id = ANY($7::text[]) ELSE
				s.meta->>'section' = ANY($2::text[])
				AND (COALESCE(s.summary, '') || ' ' || r.raw_text) ~ $4
				AND NOT ((COALESCE(s.summary, '') || ' ' || COALESCE(s.meta->>'description', '')) ~ $5) END
		ORDER BY s.published_at DESC, s.id DESC LIMIT $6`,
		[newsSources, sections, options.since ?? null, keywords.map(escape).join("|"), exclude.length ? exclude.map(escape).join("|") : "(?!)", options.limit, chosen]
	);
	return rows;
}

type Recent = { title: string; coreProblem: string; lifeDomain: string; crisisType: string; frontIllustration: string; backIllustration: string; policyIds: string[] };

/**
 * Cards and candidates from the last `days` days, for 「與近期卡片不重複」 and the category counts. A card being
 * written again is left out (`exclude`), or its own earlier version would count as a repeat.
 */
async function recentCards(db: Pool, days: number, exclude: string[] = []): Promise<Recent[]> {
	const { rows } = await db.query<Recent>(
		`SELECT COALESCE(content_json->'front'->>'title', '') AS title, COALESCE(screening->>'coreProblem', '') AS "coreProblem",
			COALESCE(life_domain, '') AS "lifeDomain", COALESCE(crisis_type, '') AS "crisisType",
			COALESCE(content_json->'front'->'illustration'->>'key', '') AS "frontIllustration",
			COALESCE(content_json->'back'->'illustration'->>'key', '') AS "backIllustration", policy_ids::text[] AS "policyIds"
		FROM crisis_card WHERE status IN ('candidate', 'pending_review', 'approved') AND updated_at > now() - make_interval(days => $1)
			AND NOT (id = ANY($2::bigint[]))
		ORDER BY updated_at DESC LIMIT 60`,
		[days, exclude]
	);
	return rows;
}

function countBy<T>(items: T[], key: (item: T) => string) {
	const counts: Record<string, number> = {};
	for (const item of items) counts[key(item)] = (counts[key(item)] ?? 0) + 1;
	return counts;
}

export type ScreenResult = { sourceId: string; title: string; status: CardStatus | "error"; reason?: string; lifeDomain?: string; crisisType?: string };

/** Steps 1–2: prefilter, then screen up to `limit` stories. Each screened story gets a crisis_card row. */
export async function screenStories(db: Pool, options: { since?: string; limit: number; newsIds?: string[]; report?: Report }): Promise<ScreenResult[]> {
	const report = options.report ?? (() => {});
	const [settings, prompt, choice] = await Promise.all([readCardSettings(), screenPrompt(), choiceFor(db, "analysis")]);
	const stories = await prefilter(db, settings, options);
	report(`粗篩後有 ${stories.length} 則新聞待篩選`);
	const results: ScreenResult[] = [];
	for (const story of stories) {
		const recent = await recentCards(db, settings.recentDays);
		const input = {
			news: { title: story.title, publisher: story.publisher, publishedDate: story.date, section: story.section, body: story.body.slice(0, settings.screenBodyChars) },
			recentCards: recent.map(({ title, coreProblem, lifeDomain, crisisType }) => ({ title, coreProblem, lifeDomain, crisisType })),
			domainCounts: countBy(recent, item => item.lifeDomain)
		};
		try {
			const output = await runNative(choice.provider, prompt.text + "\n\n## 這則新聞\n" + JSON.stringify(input), {
				model: choice.model,
				effort: choice.effort,
				schema: jsonSchema(screeningSchema),
				timeoutMs: 3 * 60_000,
				trace: "crisis-screen"
			});
			const parsed = screeningSchema.safeParse(output);
			if (!parsed.success) throw new Error(`screening does not match the schema: ${parsed.error.issues[0]?.message ?? "invalid"}`);
			const { kept, dropped } = verifyFacts(parsed.data, story.body);
			const screening = { ...parsed.data, verifiedFacts: kept, droppedFacts: dropped };
			const reason = !parsed.data.suitable ? parsed.data.rejectionReason || "不適合做成卡片" : kept.length ? undefined : "擷取的事實在原文中都找不到引句";
			const status: CardStatus = reason ? "screened_out" : "candidate";
			await db.query(
				`INSERT INTO crisis_card (source_id, status, life_domain, crisis_type, screening, rejection_reason, screen_model, screen_prompt)
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (source_id) DO NOTHING`,
				[story.sourceId, status, parsed.data.lifeDomain, parsed.data.crisisType, screening, reason ?? null, modelName(choice), prompt.version]
			);
			results.push({ sourceId: story.sourceId, title: story.title, status, reason, lifeDomain: parsed.data.lifeDomain, crisisType: parsed.data.crisisType });
			report(`${status === "candidate" ? "✓" : "✗"} ${story.title}${reason ? `（${reason}）` : ""}`);
		} catch (error) {
			// No row is written, so the story is screened again on the next run.
			results.push({ sourceId: story.sourceId, title: story.title, status: "error", reason: String(error) });
			report(`! ${story.title}：${String(error)}`);
		}
	}
	return results;
}

function modelName(choice: { provider: string; model?: string }) {
	return choice.model ? `${choice.provider}:${choice.model}` : choice.provider;
}

type Candidate = {
	id: string;
	sourceId: string;
	screening: Screening & { droppedFacts?: string[] };
	lifeDomain: string;
	crisisType: CrisisType;
	news: Story;
	/** The last audit, when it returned the card for revision: its findings go to the card step. */
	revision: Audit | null;
};

/** Order candidates so the least-used (life domain, crisis type) pair goes first, counting each pick as it is made. */
export function diversify<T extends { lifeDomain: string; crisisType: string }>(candidates: T[], recent: { lifeDomain: string; crisisType: string }[]): T[] {
	const pairs = countBy(recent, item => `${item.lifeDomain}/${item.crisisType}`);
	const domains = countBy(recent, item => item.lifeDomain);
	const left = [...candidates];
	const ordered: T[] = [];
	while (left.length) {
		let best = 0;
		for (let index = 1; index < left.length; index++) {
			const score = (item: T) => [pairs[`${item.lifeDomain}/${item.crisisType}`] ?? 0, domains[item.lifeDomain] ?? 0];
			const [a, b] = [score(left[index]!), score(left[best]!)];
			if (a[0]! < b[0]! || (a[0] === b[0] && a[1]! < b[1]!)) best = index;
		}
		const [picked] = left.splice(best, 1);
		ordered.push(picked!);
		pairs[`${picked!.lifeDomain}/${picked!.crisisType}`] = (pairs[`${picked!.lifeDomain}/${picked!.crisisType}`] ?? 0) + 1;
		domains[picked!.lifeDomain] = (domains[picked!.lifeDomain] ?? 0) + 1;
	}
	return ordered;
}

async function candidates(db: Pool, ids?: string[]): Promise<Candidate[]> {
	const { rows } = await db.query<Omit<Candidate, "news"> & { title: string; url: string; publisher: string; date: string; section: string; body: string; newsId: string }>(
		`SELECT c.id::text, c.source_id::text AS "sourceId", c.screening, c.life_domain AS "lifeDomain", c.crisis_type AS "crisisType",
			CASE WHEN c.audit_status = 'revision_required' THEN c.audit END AS revision,
			s.external_id AS "newsId", COALESCE(s.summary, '') AS title, s.link AS url, COALESCE(s.publisher, '') AS publisher,
			s.published_at::text AS date, COALESCE(s.meta->>'section', '') AS section, COALESCE(r.raw_text, '') AS body
		FROM crisis_card c JOIN source s ON s.id = c.source_id JOIN raw_document r ON r.id = s.raw_document_id
		WHERE ${ids ? "c.id = ANY($1::bigint[]) AND c.status <> 'screened_out'" : "c.status = 'candidate'"}
		ORDER BY s.published_at DESC, c.id DESC`,
		ids ? [ids] : []
	);
	return rows.map(({ newsId, title, url, publisher, date, section, body, ...row }) => ({ ...row, news: { sourceId: row.sourceId, newsId, title, url, publisher, date, section, body } }));
}

type RemedyRow = { id: string; name: string; agency: string | null; summary: string; channel: string; domains: string[] };

async function remedies(db: Pool): Promise<RemedyRow[]> {
	const { rows } = await db.query<RemedyRow>(`SELECT p.id::text, p.name, p.agency, pr.summary, pr.channel, pr.domains FROM policy_remedy pr JOIN policy p ON p.id = pr.policy_id ORDER BY p.id`);
	return rows;
}

export type GenerateResult = { id: string; title: string; status: CardStatus | "error"; reason?: string; issues?: string[] };

/** Steps 3–4 for up to `limit` candidates (or the given card IDs, to write them again). */
export async function generateCards(db: Pool, options: { limit: number; ids?: string[]; report?: Report }): Promise<GenerateResult[]> {
	const report = options.report ?? (() => {});
	const [settings, prompt, choice, catalog] = await Promise.all([readCardSettings(), readPrompt("crisis-card.md"), choiceFor(db, "generation"), remedies(db)]);
	if (!catalog.length) throw new Error("No remedies in the database: run `uv run --project packages/crawler crawler remedies` first");
	const recent = await recentCards(db, settings.recentDays, options.ids);
	const picked = diversify(
		await candidates(db, options.ids),
		recent.filter(item => item.title)
	).slice(0, options.limit);
	report(`這次寫 ${picked.length} 張卡片`);
	const results: GenerateResult[] = [];
	for (const candidate of picked) {
		try {
			const result = await generateOne(db, candidate, { settings, prompt, choice, catalog });
			results.push(result);
			report(`${result.status === "pending_review" ? "✓" : "✗"} 卡片 ${candidate.id}：${result.title}${result.reason ? `（${result.reason}）` : ""}`);
		} catch (error) {
			results.push({ id: candidate.id, title: candidate.news.title, status: "error", reason: String(error) });
			report(`! 卡片 ${candidate.id}：${String(error)}`);
		}
	}
	return results;
}

type Shared = { settings: CardSettings; prompt: { text: string; version: string }; choice: AiChoice; catalog: RemedyRow[] };

async function generateOne(db: Pool, candidate: Candidate, shared: Shared): Promise<GenerateResult> {
	const { settings, prompt, choice, catalog } = shared;
	const recent = (await recentCards(db, settings.recentDays, [candidate.id])).filter(item => item.title);
	const { droppedFacts: _, ...screening } = candidate.screening;
	const input = {
		today: today(),
		news: { title: candidate.news.title, publisher: candidate.news.publisher, publishedDate: candidate.news.date },
		screening,
		remedies: catalog.map(({ id, name, summary, channel, domains }) => ({ id, name, summary, channel, domains })),
		recentCards: recent.map(({ title, frontIllustration, backIllustration, policyIds }) => ({ title, frontIllustration, backIllustration, policyIds })),
		illustrations: {
			front: settings.illustrations.front.map(({ key, label }) => ({ key, label })),
			back: settings.illustrations.back.map(({ key, label }) => ({ key, label }))
		}
	};
	let feedback = candidate.revision ? `\n\n## 查核意見\n上一版卡片經獨立查核，需要修正以下問題。只能使用現有資料修正，不得補上查無依據的內容：\n${revisionFeedback(candidate.revision)}` : "";
	for (let attempt = 1; attempt <= 2; attempt++) {
		const output = await runNative(choice.provider, prompt.text + "\n\n## 這張卡片的資料\n" + JSON.stringify(input) + feedback, {
			model: choice.model,
			effort: choice.effort,
			schema: jsonSchema(cardOutputSchema),
			tools: true,
			timeoutMs: 8 * 60_000,
			trace: "crisis-card"
		});
		const parsed = cardOutputSchema.safeParse(output);
		if (!parsed.success) throw new Error(`card does not match the schema: ${parsed.error.issues[0]?.message ?? "invalid"}`);
		const card = punctuateAll(parsed.data);
		if (card.status === "rejected") {
			const reason = card.rejectionReason || "找不到能回應困境的現行政策";
			await saveCard(db, candidate.id, { status: "rejected", reason, model: modelName(choice), prompt: prompt.version });
			return { id: candidate.id, title: candidate.news.title, status: "rejected", reason };
		}
		const context = await checkContext(db, card, candidate.news.body, settings, recent);
		const check = checkCard(card, context);
		if (check.errors.length && attempt === 1) {
			feedback = `\n\n## 上一版的問題\n上一版卡片有以下問題，請修正後重新輸出整張卡片：\n${check.errors.map(error => `- ${error}`).join("\n")}`;
			continue;
		}
		if (check.errors.length) {
			await saveCard(db, candidate.id, { status: "rejected", reason: "自動檢查未通過", issues: check.errors, model: modelName(choice), prompt: prompt.version });
			return { id: candidate.id, title: card.front.title, status: "rejected", reason: "自動檢查未通過", issues: check.errors };
		}
		const content = await assembleCard(db, candidate, check.output, settings);
		await saveCard(db, candidate.id, {
			status: "pending_review",
			content,
			issues: check.warnings,
			citedIds: [...new Set(check.output.back.solutions.flatMap(solution => solution.citedIds))],
			policyIds: [...new Set([...check.output.back.solutions.map(solution => solution.policyId), ...check.output.back.relatedPolicyIds])],
			model: modelName(choice),
			prompt: prompt.version
		});
		return { id: candidate.id, title: card.front.title, status: "pending_review", issues: check.warnings };
	}
	throw new Error("unreachable");
}

async function checkContext(db: Pool, card: CardOutput, body: string, settings: CardSettings, recent: Recent[]) {
	const policyIds = [...new Set([...card.back.solutions.map(solution => solution.policyId), ...card.back.relatedPolicyIds])];
	const { rows } = await db.query<{ id: string }>("SELECT id::text FROM policy WHERE id = ANY($1::bigint[])", [policyIds]);
	const documents = await citable(db, [...new Set(card.back.solutions.flatMap(solution => solution.citedIds))]);
	return {
		body,
		policies: new Set(rows.map(row => row.id)),
		citable: new Set(documents.keys()),
		frontIllustrations: new Set(settings.illustrations.front.map(item => item.key)),
		backIllustrations: new Set(settings.illustrations.back.map(item => item.key)),
		recent
	};
}

type PolicyRow = { id: string; name: string; agency: string | null; channel: string | null; url: string | null; hasPage: boolean };

/** The card as served: names, links and sources from the database; the model's words for the rest. */
export async function assembleCard(db: Pool, candidate: Candidate, card: CardOutput, settings: CardSettings): Promise<Card> {
	const solutions = card.back.solutions;
	const policyIds = [...new Set([...solutions.map(solution => solution.policyId), ...card.back.relatedPolicyIds])];
	const [{ rows }, documents] = await Promise.all([
		db.query<PolicyRow>(
			`SELECT p.id::text, p.name, p.agency, pr.channel, p.url, EXISTS (SELECT 1 FROM generated_page g WHERE g.policy_id = p.id) AS "hasPage"
			FROM policy p LEFT JOIN policy_remedy pr ON pr.policy_id = p.id WHERE p.id = ANY($1::bigint[])`,
			[policyIds]
		),
		citable(db, [...new Set(solutions.flatMap(solution => solution.citedIds))])
	]);
	const policies = new Map(rows.map(row => [row.id, row]));
	const policy = (id: string): ApiModels["CrisisPolicy"] => {
		const row = policies.get(id)!;
		return {
			id: row.id,
			name: row.name,
			...(row.agency ? { agency: row.agency } : {}),
			...(row.channel ? { channel: row.channel } : {}),
			...(row.url && /^https?:\/\//.test(row.url) ? { url: row.url } : {}),
			hasPage: row.hasPage
		};
	};
	const picture = (side: "front" | "back", key: string): ApiModels["CrisisIllustration"] => {
		const item = settings.illustrations[side].find(entry => entry.key === key)!;
		return { key, label: item.label, prompt: `${side === "front" ? settings.illustrations.frontStyle : settings.illustrations.backStyle} Object: ${item.object}.` };
	};
	const { screening, news } = candidate;
	return {
		schemaVersion: 1,
		id: `card-${candidate.id}`,
		asOf: today(),
		category: {
			lifeDomain: candidate.lifeDomain,
			crisisType: candidate.crisisType,
			crisisTypeLabel: crisisTypes[candidate.crisisType],
			secondaryTags: screening.secondaryTags,
			solutionTypes: [...new Set(solutions.map(solution => solution.solutionType))]
		},
		news: {
			newsId: news.newsId,
			title: news.title,
			publisher: news.publisher,
			publishedDate: news.date,
			url: news.url,
			verifiedFacts: screening.verifiedFacts.map(item => item.fact),
			unverifiedClaims: screening.unverifiedClaims
		},
		front: {
			title: card.front.title,
			scenario: card.front.scenario,
			coreProblem: screening.coreProblem,
			consequences: card.front.consequences,
			adaptationNotice,
			adaptedDetails: card.front.adaptedDetails,
			illustration: picture("front", card.front.illustration),
			cta: frontCta
		},
		back: {
			itemName: card.back.itemName,
			title: card.back.title,
			illustration: picture("back", card.back.illustration),
			solutions: solutions.map(solution => ({
				problem: solution.problem,
				policy: policy(solution.policyId),
				solutionType: solution.solutionType,
				action: solution.action,
				eligibility: solution.eligibility,
				limitations: solution.limitations,
				authority: solution.authority,
				sources: solution.citedIds.map(id => documents.get(id)!)
			})),
			relatedPolicies: card.back.relatedPolicyIds.filter(id => !solutions.some(solution => solution.policyId === id)).map(policy),
			cta: card.back.cta
		}
	};
}

type Saved = { status: CardStatus; reason?: string; content?: Card; issues?: string[]; citedIds?: string[]; policyIds?: string[]; model: string; prompt: string };

async function saveCard(db: Pool, id: string, saved: Saved) {
	await db.query(
		`UPDATE crisis_card SET status = $2, rejection_reason = $3, content_json = $4, issues = $5, cited_ids = $6, policy_ids = $7::bigint[],
			card_model = $8, card_prompt = $9, updated_at = now(), reviewed_at = NULL,
			audit = NULL, audit_status = NULL, audit_model = NULL, audit_prompt = NULL, audited_at = NULL
		WHERE id = $1`,
		[id, saved.status, saved.reason ?? null, saved.content ?? null, saved.issues ?? [], saved.citedIds ?? [], saved.policyIds ?? [], saved.model, saved.prompt]
	);
}

export type CardRow = {
	id: string;
	status: CardStatus;
	auditStatus: string | null;
	lifeDomain: string | null;
	crisisType: string | null;
	title: string;
	news: string;
	issues: string[];
	reason: string | null;
	updatedAt: string;
};

/** For review: cards by status, newest change first. */
export async function listCards(db: Pool, status?: CardStatus): Promise<CardRow[]> {
	const { rows } = await db.query<CardRow>(
		`SELECT c.id::text, c.status, c.audit_status AS "auditStatus", c.life_domain AS "lifeDomain", c.crisis_type AS "crisisType",
			COALESCE(c.content_json->'front'->>'title', '') AS title, COALESCE(s.summary, '') AS news, c.issues, c.rejection_reason AS reason,
			to_char(c.updated_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD HH24:MI') AS "updatedAt"
		FROM crisis_card c JOIN source s ON s.id = c.source_id
		WHERE $1::text IS NULL OR c.status = $1 ORDER BY c.updated_at DESC, c.id DESC LIMIT 200`,
		[status ?? null]
	);
	return rows;
}

/** Everything about one card: the screening, the card and what the checks said. */
export async function showCard(db: Pool, id: string) {
	const { rows } = await db.query(
		`SELECT c.id::text, c.status, c.screening, c.content_json AS card, c.issues, c.rejection_reason AS reason,
			c.audit_status AS "auditStatus", c.audit, c.audit_model AS "auditModel", c.audit_prompt AS "auditPrompt",
			c.screen_model AS "screenModel", c.screen_prompt AS "screenPrompt", c.card_model AS "cardModel", c.card_prompt AS "cardPrompt",
			s.summary AS "newsTitle", s.link AS "newsUrl"
		FROM crisis_card c JOIN source s ON s.id = c.source_id WHERE c.id = $1`,
		[id]
	);
	return rows[0];
}

/** A reviewer's decision. Only a card waiting for review can be approved; any card that has one can be turned down. */
export async function reviewCard(db: Pool, id: string, decision: { approve: true } | { approve: false; reason: string }) {
	const { rowCount } = decision.approve
		? await db.query(
				"UPDATE crisis_card SET status = 'approved', reviewed_at = now(), updated_at = now() WHERE id = $1 AND status = 'pending_review' AND audit_status IN ('approved', 'pending_review')",
				[id]
			)
		: await db.query("UPDATE crisis_card SET status = 'rejected', rejection_reason = $2, reviewed_at = now(), updated_at = now() WHERE id = $1 AND content_json IS NOT NULL", [
				id,
				`審核退回：${decision.reason}`
			]);
	return (rowCount ?? 0) > 0;
}

/** 本日抽卡: the approved cards take turns, one per day in Taiwan time. */
export async function todaysCard(db: Pool, now = Date.now()): Promise<Card | undefined> {
	const { rows } = await db.query<{ content: Card }>("SELECT content_json AS content FROM crisis_card WHERE status = 'approved' ORDER BY reviewed_at, id");
	if (!rows.length) return;
	const day = Math.floor((now + 8 * 3600_000) / 86_400_000);
	return rows[day % rows.length]!.content;
}

/** An approved card by its public ID (card-<n>). */
export async function approvedCard(db: Pool, publicId: string): Promise<Card | undefined> {
	const match = /^card-([1-9]\d{0,18})$/.exec(publicId);
	if (!match) return;
	const { rows } = await db.query<{ content: Card }>("SELECT content_json AS content FROM crisis_card WHERE id = $1 AND status = 'approved'", [match[1]]);
	return rows[0]?.content;
}
