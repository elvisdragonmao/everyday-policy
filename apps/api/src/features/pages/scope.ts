/**
 * Analysis: from the user's description to one of — ask a narrowing question, show an existing page, or
 * generate a new one. Follows page-generation.md: retrieve candidates first, let the model estimate the
 * scope (six dimensions, policy clusters and their information cost), then decide with fixed rules here,
 * not by the model's own judgement.
 */
import { policyCategories } from "@everyday-policy/contracts";
import type { Pool } from "pg";
import { z } from "zod";
import type { ApiModels } from "../../validation.js";
import { runNative } from "../ai/native.js";
import { readPrompt, readPromptJson, writeTrace } from "../ai/prompts.js";
import { choiceFor } from "../ai/settings.js";
import type { Catalog } from "../policies/catalog.js";
import { jsonSchema, scopeSchema, type ScopeEstimate } from "./schema.js";
import { searchQuestionPages } from "./store.js";
import { searchPolicies } from "./tools.js";
import { hasPolicyTopic, isGenerationCommand } from "./topic.js";

type Input = ApiModels["AnalysisRequest"];
type Result = ApiModels["AnalysisResult"];

/** Choice that skips additional questions after the topic is established. */
export const generateChoice = "__generate__";

const dimension = z.number().min(0);
/** The tuning numbers, from prompts/scope-rules.json (explained in prompts/README.md). */
const rulesSchema = z.object({
	weights: z.object({ breadth: dimension, ambiguity: dimension, jurisdiction: dimension, audience: dimension, mechanism: dimension, time: dimension }),
	pageBudget: z.number().positive(),
	broadScore: z.number().min(0).max(100),
	minIntentConfidence: z.number().min(0).max(1),
	maxAmbiguity: z.number().min(0).max(4),
	maxLoadRatio: z.number().positive(),
	minCoverage: z.number().min(0).max(1),
	maxClarifyingTurns: z.number().int().min(0),
	minQuestionUtility: z.number(),
	questionFriction: z.number().min(0)
});
export type ScopeRules = z.infer<typeof rulesSchema>;
export const readScopeRules = () => readPromptJson("scope-rules.json", rulesSchema);

export type Decision = "clarify" | "duplicate" | "generate" | "no_match";
export type Rule = ApiModels["ScopeReport"]["rule"];

/**
 * The fixed rules of page-generation.md sections 2, 5 and 7, in order; the first that applies decides.
 * The model only estimates; it never decides by itself. Its self-reported confidence must agree with its own
 * ambiguity rating before a page is generated directly (section 7: do not trust an LLM's confidence alone).
 */
export function decide(estimate: ScopeEstimate, context: { turns: number; forced: boolean; duplicate: boolean; confirmed?: boolean }, rules: ScopeRules) {
	const totalWeight = Object.values(rules.weights).reduce((sum, weight) => sum + weight, 0) || 1;
	const score = (100 / totalWeight) * Object.entries(rules.weights).reduce((sum, [name, weight]) => sum + (weight * estimate.dimensions[name as keyof ScopeRules["weights"]]) / 4, 0);
	const load = estimate.clusters.reduce((sum, cluster) => sum + cluster.cost, 0) / rules.pageBudget;
	// Share of the needed clusters' information cost one page can hold, computed rather than taken from the model.
	const coverage = load > 0 ? Math.min(1, 1 / load) : 1;
	const options = new Set(estimate.clarification.options.map(option => option.trim()).filter(Boolean));
	const askable = Boolean(estimate.clarification.question.trim()) && options.size >= 2;
	// U(q) = G(q) - λF(q): one multiple-choice question has the same friction on every turn.
	const utility = askable ? estimate.clarification.expectedReduction - rules.questionFriction : 0;

	const ready =
		estimate.intent !== "unspecified" &&
		(estimate.intentConfidence >= rules.minIntentConfidence || (context.confirmed === true && estimate.intent === "specific" && estimate.dimensions.ambiguity <= 1)) &&
		estimate.dimensions.ambiguity <= rules.maxAmbiguity &&
		hasPolicyTopic(estimate.title) &&
		hasPolicyTopic(estimate.normalizedIssue);
	const checks: [Rule, boolean, Decision][] = [
		["not_relevant", !estimate.relevant, "no_match"],
		["needs_topic", !ready, "clarify"],
		["duplicate", context.duplicate, "duplicate"],
		["user_skipped", context.forced, "generate"],
		["overview", estimate.intent === "overview", "generate"],
		["clear_and_fits", load <= rules.maxLoadRatio && coverage >= rules.minCoverage && score < rules.broadScore, "generate"],
		["turn_limit", context.turns >= rules.maxClarifyingTurns, "generate"],
		["useful_question", askable && utility >= rules.minQuestionUtility, "clarify"],
		["no_useful_question", true, "generate"]
	];
	const [rule, , decision] = checks.find(([, applies]) => applies)!;
	// A broad page that is generated anyway becomes an overview of the sub-issues.
	const intent: "analysis" | "overview" = estimate.intent === "overview" || load > rules.maxLoadRatio ? "overview" : "analysis";
	const round = (value: number, places = 2) => Math.round(value * 10 ** places) / 10 ** places;
	return {
		decision,
		intent,
		canSkip: ready && estimate.relevant,
		canAsk: askable && context.turns < rules.maxClarifyingTurns,
		report: {
			score: round(score, 1),
			loadRatio: round(load),
			intentConfidence: estimate.intentConfidence,
			coverage: round(coverage),
			questionUtility: round(utility),
			dimensions: estimate.dimensions,
			rule,
			clusters: estimate.clusters.map(({ name, cost }) => ({ name, cost }))
		}
	};
}

export function activeInquiry(history: NonNullable<Input["context"]>) {
	const completed = history.findLastIndex(turn => turn.role === "assistant" && turn.state !== "clarify");
	return history.slice(completed + 1);
}

type History = NonNullable<Input["context"]>;
const genericAnswer = /^(其他|不知道|不確定|都可以|都好|對啊?|是的?|好啊?|沒錯|隨便|以上皆是|就是剛才那個)[。！!？?]*$/;
const normalize = (text: string) => text.normalize("NFKC").replace(/[\s\p{P}]+/gu, "");

/** Require two distinct pieces of user evidence. An assistant suggestion alone never counts. */
export function confirmedFocus(estimate: ScopeEstimate, words: string[]) {
	const aspect = normalize(estimate.aspect);
	const issue = normalize(estimate.normalizedIssue);
	if (aspect.length < 2 || genericAnswer.test(aspect) || !issue.includes(aspect)) return false;
	const answers = words.map(normalize);
	if (genericAnswer.test(answers.at(-1) ?? "")) return false;
	const focus = answers.findLastIndex(word => word.length >= 2 && !genericAnswer.test(word) && aspect.includes(word));
	if (focus < 1) return false;
	const topic = issue.replaceAll(aspect, "");
	return answers.slice(0, focus).some(word => word.length >= 2 && !genericAnswer.test(word) && topic.includes(word) && !aspect.includes(word));
}

const formats: Record<string, NonNullable<ApiModels["PagePlan"]["chartPreference"]>> = {
	圓餅圖: "pie",
	餅圖: "pie",
	環狀圖: "pie",
	甜甜圈圖: "pie",
	長條圖: "bar",
	柱狀圖: "bar",
	條形圖: "bar",
	折線圖: "line",
	趨勢圖: "line",
	散佈圖: "scatter",
	散布圖: "scatter",
	散點圖: "scatter",
	儀表圖: "gauge",
	儀表板圖: "gauge",
	漏斗圖: "funnel",
	雷達圖: "radar",
	蜘蛛網圖: "radar"
};
const formatPattern = new RegExp(
	`(不要|不用|不想|取消|無需)?(?:再|用|看|畫|顯示|使用|呈現|幫我|\\s)*(${Object.keys(formats).join("|")}|圖表|\\b(?:pie|bar|line|scatter|gauge|funnel|radar)\\s*(?:chart|plot)\\b)`,
	"gi"
);
export function chartPreference(words: string[]): ApiModels["PagePlan"]["chartPreference"] {
	let preferred: ApiModels["PagePlan"]["chartPreference"];
	for (const text of words) {
		for (const match of text.matchAll(formatPattern)) {
			const name = match[2]!.toLowerCase();
			const kind = formats[name] ?? Object.values(formats).find(value => name.startsWith(value));
			if (match[1]) {
				if (!kind || kind === preferred) preferred = undefined;
			} else if (kind) preferred = kind;
		}
	}
	return preferred;
}

export function contextualQuestion(estimate: ScopeEstimate, history: History, words: string[]) {
	const prompt = estimate.clarification.question.trim();
	const repeated = history.some(turn => turn.role === "assistant" && turn.text.includes(prompt));
	const topic = words.findLast(word => word.length >= 2 && word.length <= 32 && !genericAnswer.test(word));
	if (prompt && !repeated) return prompt;
	if (repeated && topic && history.some(turn => turn.role === "assistant" && turn.text.includes(`關於「${topic}」`))) {
		const choices = estimate.clarification.options.filter(Boolean).slice(0, 2);
		if (choices.length === 2) return `你比較在意「${choices[0]}」還是「${choices[1]}」？也可以補充其他方向。`;
	}
	if (topic) return `關於「${topic}」，你最想弄清楚哪一點？只要補充這一點就好。`;
	return "你現在最想解決哪個問題？可以只說一個關鍵字。";
}

const bereavementTopics = new Map([
	["身後手續與文件", { question: "你想先了解哪一道身後手續？", options: ["死亡登記", "繼承與遺產文件", "其他行政手續"] }],
	["喪葬給付或補助", { question: "你想先查哪一類給付或補助？", options: ["勞保或國保給付", "地方喪葬補助", "不確定可以查哪一種"] }],
	["喪假與工作安排", { question: "你最想先弄清楚哪件事？", options: ["喪假天數", "請假方式與文件", "請假期間的薪資"] }]
]);

export function guideBereavement(estimate: ScopeEstimate, description: string, history: NonNullable<Input["context"]> = []): ScopeEstimate {
	const disclosure = /^(?:我(?:的)?(?:媽媽?|母親|爸爸?|父親|家人|親人|阿嬤|阿公)|(?:家人|親人))(?:剛剛?|昨天|今天|前幾天)?(?:死了|去世了?|過世了?|走了)[。！.!\s]*$/;
	const first = !history.length && disclosure.test(description.trim());
	const topic = history.length === 2 && history[0]?.role === "user" && disclosure.test(history[0].text.trim()) ? bereavementTopics.get(description.trim()) : undefined;
	if (!first && !topic) return estimate;
	return {
		...estimate,
		relevant: true,
		reply: first ? "聽到這個消息，我很遺憾。你可以先從眼前最需要處理的一件事開始。" : "我們可以先從最急著確認的一項開始。",
		intent: "unspecified",
		intentConfidence: 0.3,
		dimensions: { ...estimate.dimensions, ambiguity: 4 },
		clarification: { ...(topic ?? { question: "你現在比較想先了解哪一件事？", options: [...bereavementTopics.keys()] }), expectedReduction: 0.7 }
	};
}

/** The offered pages the model named, without repeats or IDs it was not given. */
export function pickPages<T>(offered: Map<string, T>, ids: string[]): T[] {
	return [...new Set(ids.map(id => id.trim()))].flatMap(id => offered.get(id) ?? []).slice(0, 3);
}

export async function analyzeScope(db: Pool, catalog: Catalog, input: Input, signal: AbortSignal): Promise<Result> {
	const answers = input.answers ?? [];
	const isControl = isGenerationCommand(input.description);
	const description = isControl ? "" : input.description.trim();
	const forced = isControl || answers.includes(generateChoice);
	const history = activeInquiry(input.context ?? []).filter(turn => turn.role !== "user" || !isGenerationCommand(turn.text));
	const query = [description, ...answers.filter(answer => answer !== generateChoice), ...history.filter(turn => turn.role === "user").map(turn => turn.text)].join(" ").trim();
	const topicPrompt = "你可以先說一件想了解的事，例如遇到什麼狀況，或想查哪項補助、資格或辦理方式。";
	if (!query && !input.image) return { state: "clarify", reply: topicPrompt, policies: [] };

	const [policies, questionPages] = await Promise.all([searchPolicies(db, query, 15), searchQuestionPages(db, query, 6)]);
	const policyPages = (await Promise.all(policies.filter(policy => policy.hasPage).map(policy => catalog.page(policy.id)))).flatMap(page => (page ? [page.policy] : []));
	const cards = new Map([...questionPages.map(match => [match.card.id, match.card] as const), ...policyPages.map(card => [card.id, card] as const)]);
	const existing = [
		...questionPages.map(match => ({ id: match.card.id, title: match.card.title, question: match.question, aspect: match.aspect ?? "", summary: match.card.summary ?? "" })),
		...policyPages.map(card => ({ id: card.id, title: card.title, question: "", aspect: "", summary: card.summary ?? "" }))
	];

	const [choice, prompt, rules] = await Promise.all([choiceFor(db, "analysis"), readPrompt("analysis.md", { categories: policyCategories.join("、") }), readScopeRules()]);
	const conversation = description ? [...history, { role: "user" as const, text: description }] : history;
	const words = conversation.filter(turn => turn.role === "user").map(turn => turn.text);
	const turns = history.filter(turn => turn.role === "assistant" && turn.state === "clarify").length;
	const preferred = chartPreference(words);
	const raw = await runNative(
		choice.provider,
		prompt.text +
			"\n\n" +
			JSON.stringify({
				conversation,
				generationRequested: forced,
				clarificationLimitReached: turns >= rules.maxClarifyingTurns,
				chartPreference: preferred,
				candidatePolicies: policies.map(({ id, name, summary }) => ({ id, name, summary: summary ?? "" })),
				existingPages: existing
			}),
		{ model: choice.model, effort: choice.effort, schema: jsonSchema(scopeSchema), timeoutMs: 60_000, signal, trace: "analysis", image: input.image }
	);
	const originalEstimate = scopeSchema.parse(raw);
	const estimate = guideBereavement(originalEstimate, description, history);
	const reply = estimate.reply.trim() || "我會依照你提到的情況，整理相關政策。";

	const candidateIds = new Set(policies.map(policy => policy.id));
	const clusters = estimate.clusters.map(cluster => ({ ...cluster, policyIds: cluster.policyIds.filter(id => candidateIds.has(id)) }));
	const duplicate = preferred ? undefined : cards.get(estimate.duplicateOf.trim());
	const matching = pickPages(cards, [estimate.duplicateOf, ...estimate.matchingPageIds]);
	const confirmed = turns > 0 && confirmedFocus(estimate, words);
	const { decision, intent, canSkip, canAsk, report: scope } = decide({ ...estimate, clusters }, { turns, forced, confirmed, duplicate: Boolean(duplicate) }, rules);
	await writeTrace("analysis-decision", { promptVersion: prompt.version, rules, conversation, turns, forced, estimate, decision, scope });

	if (decision === "no_match") return { state: "no_match", reply: estimate.reply.trim() || undefined, policies: [], scope };
	if (decision === "clarify") {
		if (!canAsk) return { state: "clarify", reply: contextualQuestion(estimate, history, words), policies: [], scope };
		const options = [...new Set(estimate.clarification.options.map(option => option.trim()).filter(Boolean))].slice(0, 5);
		const choices = options.map(option => ({ id: option, label: option }));
		if (canSkip) choices.push({ id: generateChoice, label: "直接幫我整理" });
		return {
			state: "clarify",
			reply: estimate.reply.trim() || undefined,
			question: { prompt: estimate.clarification.question.trim(), choices },
			policies: [],
			scope
		};
	}
	const clustered = clusters.flatMap(cluster => cluster.policyIds);
	const policyIds = [...new Set(clustered.length ? clustered : policies.slice(0, 5).map(policy => policy.id))].slice(0, 12);
	return {
		state: decision === "duplicate" ? "results" : "generate",
		reply: confirmed && estimate.intentConfidence < rules.minIntentConfidence ? `我會先整理「${estimate.title.trim()}」的相關資料。` : reply,
		policies: matching,
		plan: {
			...(preferred ? { chartPreference: preferred } : {}),
			title: estimate.title.trim().slice(0, 120),
			question: estimate.normalizedIssue.trim().slice(0, 300),
			...(estimate.aspect.trim() ? { aspect: estimate.aspect.trim() } : {}),
			intent,
			policyIds,
			category: estimate.category,
			...(estimate.assumptions.length ? { assumptions: estimate.assumptions } : {})
		},
		scope
	};
}
