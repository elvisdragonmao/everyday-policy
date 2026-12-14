/**
 * The checks a program can make on a 每日一政策 question (prompts/quiz-question.md, step 7). Pure
 * functions: the pipeline gathers what they need from the database. Errors make the question unusable (the
 * model is asked once more, then the question is rejected); warnings are shown to the reviewer.
 */
import type { PolicyStatus } from "@everyday-policy/contracts";
import { squash, textLength } from "../cards/checks.js";
import type { QuizOutput } from "./schema.js";

/** Text compared without whitespace, punctuation or symbols, so 「怎麼辦？」 and 「怎麼辦」 are the same. */
export function plain(text: string) {
	return squash(text).replace(/[\p{P}\p{S}]/gu, "");
}

/** How alike two texts are: the Dice coefficient of their character pairs, 0 (nothing shared) to 1. */
export function similarity(a: string, b: string) {
	const pairs = (text: string) => {
		const chars = [...plain(text)];
		const counts = new Map<string, number>();
		for (let index = 0; index + 1 < chars.length; index++) {
			const pair = chars[index]! + chars[index + 1]!;
			counts.set(pair, (counts.get(pair) ?? 0) + 1);
		}
		return { counts, total: Math.max(0, chars.length - 1) };
	};
	const [x, y] = [pairs(a), pairs(b)];
	if (!x.total || !y.total) return plain(a) === plain(b) ? 1 : 0;
	let shared = 0;
	for (const [pair, count] of x.counts) shared += Math.min(count, y.counts.get(pair) ?? 0);
	return (2 * shared) / (x.total + y.total);
}

/** What the database says about a policy's standing. There is no status column, so this is all there is to go on. */
export type StatusFacts = {
	/** policy.measure_type: '救濟管道' for the curated remedy catalog. */
	measureType: string | null;
	/** The laws linked to the policy that have a 全國法規資料庫 code. */
	laws: { abandoned: boolean }[];
};

/**
 * The status the database settles, or null when only the documents can tell (then the model decides from
 * them and the reviewer checks). Only a remedy from the curated catalog is settled: its articles were
 * chosen by hand and are current, so it is 現行. Other policy–law links are found by keyword and may name an
 * old law the policy only mentions, so a repealed link is a warning (see `lawsRepealed`), not a status.
 * Events (院會決議, 施政報告) do not say which stage a policy is at, so they go to the model as evidence.
 */
export function derivedStatus(facts: StatusFacts): PolicyStatus | null {
	if (facts.measureType === "救濟管道" && facts.laws.some(law => !law.abandoned)) return "現行";
	return null;
}

/** Whether every law linked to the policy is repealed (and there is at least one). */
export const lawsRepealed = (facts: StatusFacts) => facts.laws.length > 0 && facts.laws.every(law => law.abandoned);

/** Statuses whose rules people can rely on today (or once in force); anything else is not a right yet. */
const binding = new Set<PolicyStatus>(["現行", "已通過未施行"]);

export const optionLetters = ["A", "B", "C", "D"] as const;

export type QuizContext = {
	/** Policies a question may name as related: IDs that exist. */
	policies: Set<string>;
	/** Cited IDs that exist and may be cited. */
	citable: Set<string>;
	illustrations: Set<string>;
	bannedTitles: string[];
	/** derivedStatus() for the question's policy. */
	derivedStatus: PolicyStatus | null;
	/** lawsRepealed() for the question's policy. */
	lawsRepealed: boolean;
	/** Recent questions, to keep scenarios and titles from repeating. */
	recent: { scenario: string; titles: string[] }[];
};

export type QuizCheck = { errors: string[]; warnings: string[]; output: QuizOutput };

/**
 * Check a question the model wrote. Citations the database does not hold and unknown related policies are
 * removed (with a warning); what is left is returned in `output`.
 */
export function checkQuestion(question: QuizOutput, context: QuizContext): QuizCheck {
	const errors: string[] = [];
	const warnings: string[] = [];
	const { options } = question;

	if (!question.scenario.trim() || !question.question.trim()) errors.push("缺少情境或題目");
	const scenario = textLength(question.scenario);
	if (scenario < 20 || scenario > 60) warnings.push(`情境 ${scenario} 字，原則是 20–60 字`);
	if (options.length < 2 || options.length > 4) errors.push(`有 ${options.length} 個選項，必須是 2–4 個`);

	// Policy status: never a proposal written as a right people already have.
	const status = question.policyStatus;
	if (context.derivedStatus && status !== context.derivedStatus) errors.push(`政策狀態寫成「${status}」，但資料庫顯示是「${context.derivedStatus}」`);
	if (question.questionType === "B" && !binding.has(status)) errors.push(`權益認知型只能用於現行或已通過的政策，這項政策是「${status}」`);
	if (question.questionType === "A" && !binding.has(status)) warnings.push(`日常困境型的行動建議要建立在現行規定上，這項政策是「${status}」`);
	if (context.lawsRepealed && binding.has(status)) warnings.push(`相關法規都已廢止，請確認政策是否仍是「${status}」`);
	if (!question.statusNote.trim()) warnings.push("沒有說明政策狀態的依據");
	const statusCitedIds = question.statusCitedIds.filter(id => context.citable.has(id));
	if (!statusCitedIds.length) warnings.push("政策狀態沒有可引用的官方依據");

	// Correct answers: only 權益認知型 may have one, and it must name an option.
	const letters = optionLetters.slice(0, options.length) as string[];
	if (question.hasCorrectAnswer && question.questionType !== "B") {
		errors.push(question.questionType === "C" ? "價值取捨型不得設定正確答案" : `只有權益認知型可以設定正確答案，這題是 ${question.questionType} 型`);
	}
	if (question.hasCorrectAnswer && !letters.includes(question.correctOptionId)) errors.push(`正確答案「${question.correctOptionId}」不是任何一個選項`);
	if (!question.hasCorrectAnswer && question.correctOptionId) errors.push("沒有正確答案，correctOptionId 必須留空");

	const banned = context.bannedTitles.map(plain).filter(Boolean);
	const output = options.map((option, index) => {
		const label = `選項 ${letters[index] ?? index + 1}`;
		const feedback = option.feedback;
		if (!option.text.trim()) errors.push(`${label} 沒有內容`);
		for (const field of ["title", "policyExplanation", "everydayRelevance", "suggestedActionOrTradeoff"] as const) {
			if (!feedback[field].trim()) errors.push(`${label} 的回饋缺少 ${field}`);
		}
		const title = plain(feedback.title);
		if (banned.some(item => title === item || title.includes(item))) errors.push(`${label} 的標題「${feedback.title}」是沒有資訊的通用標題`);
		if (title && plain(option.text) && (title === plain(option.text) || similarity(feedback.title, option.text) >= 0.8)) {
			errors.push(`${label} 的標題只是重述選項，沒有揭露政策知識`);
		}
		if (!context.illustrations.has(feedback.illustration)) errors.push(`${label} 的插圖 ${feedback.illustration} 不在插圖清單中`);
		const citedIds = feedback.citedIds.filter(id => context.citable.has(id));
		const removed = feedback.citedIds.filter(id => !context.citable.has(id));
		if (removed.length) warnings.push(`${label} 移除了無法引用的來源 ${removed.join("、")}`);
		if (!citedIds.length) errors.push(`${label} 的回饋沒有可引用的官方依據`);
		const relatedPolicyIds = feedback.relatedPolicyIds.filter(id => context.policies.has(id));
		if (relatedPolicyIds.length < feedback.relatedPolicyIds.length) warnings.push(`${label} 移除了不存在的相關政策`);
		return { ...option, feedback: { ...feedback, citedIds, relatedPolicyIds } };
	});

	// Each option needs its own feedback, not the same explanation under another title.
	for (let i = 0; i < options.length; i++) {
		for (let j = i + 1; j < options.length; j++) {
			const [a, b] = [options[i]!, options[j]!];
			const pair = `選項 ${letters[i]} 和 ${letters[j]}`;
			if (plain(a.text) === plain(b.text)) errors.push(`${pair} 的內容相同`);
			if (plain(a.feedback.title) === plain(b.feedback.title)) errors.push(`${pair} 的回饋標題相同`);
			if (similarity(a.feedback.policyExplanation, b.feedback.policyExplanation) >= 0.8) errors.push(`${pair} 的政策解釋幾乎相同`);
			if (similarity(a.feedback.suggestedActionOrTradeoff, b.feedback.suggestedActionOrTradeoff) >= 0.8) warnings.push(`${pair} 的行動建議或取捨幾乎相同`);
			if (a.feedback.illustration === b.feedback.illustration) warnings.push(`${pair} 用了同一張插圖`);
		}
	}

	for (const recent of context.recent) {
		if (similarity(recent.scenario, question.scenario) >= 0.7) {
			warnings.push("情境和近期的題目相似");
			break;
		}
	}
	const recentTitles = new Set(context.recent.flatMap(item => item.titles.map(plain)));
	if (options.some(option => recentTitles.has(plain(option.feedback.title)))) warnings.push("回饋標題和近期的題目重複");

	return { errors, warnings, output: { ...question, statusCitedIds, options: output } };
}
