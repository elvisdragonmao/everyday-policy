/**
 * The checks a program can make on a screening or a card (prompts/crisis-screen.md and crisis-card.md,
 * step 10). Pure functions: the pipeline gathers what they need from the database. Errors make the card
 * unusable (the model is asked once more, then the card is rejected); warnings are shown to the reviewer.
 */
import type { CardOutput, Screening } from "./schema.js";

/** Text compared without whitespace, so a quote still matches across the story's line breaks. */
export function squash(text: string) {
	return text.replace(/\s+/g, "");
}

/** Length as a reader counts it: characters, not UTF-16 units, without whitespace. */
export function textLength(text: string) {
	return [...squash(text)].length;
}

/** Keep the facts whose quote is in the story; the rest were not found there. */
export function verifyFacts(screening: Screening, body: string) {
	const story = squash(body);
	const kept: Screening["verifiedFacts"] = [];
	const dropped: string[] = [];
	for (const item of screening.verifiedFacts) {
		const quote = squash(item.quote).replace(/^[「『"]|[」』"]$/g, "");
		if (quote.length >= 6 && story.includes(quote)) kept.push(item);
		else dropped.push(item.fact);
	}
	return { kept, dropped };
}

/** Numbers (amounts, counts, dates) written as digits in a text, thousands separators removed. */
export function numbersIn(text: string) {
	return [...new Set((text.match(/\d+(?:[.,]\d+)*/g) ?? []).map(number => number.replace(/,/g, "")))];
}

const vagueCta = /^(了解更多|看更多|查看更多|更多資訊|點此|點我|learn more|more)$/i;

export type CardContext = {
	/** The story's text: every number in the scenario must appear in it. */
	body: string;
	/** Policies the card may name: IDs that exist. */
	policies: Set<string>;
	/** Cited IDs that exist and may be cited. */
	citable: Set<string>;
	frontIllustrations: Set<string>;
	backIllustrations: Set<string>;
	/** Recent cards, to keep titles and pictures from repeating. */
	recent: { title: string; frontIllustration: string; backIllustration: string }[];
};

export type CardCheck = { errors: string[]; warnings: string[]; output: CardOutput };

/**
 * Check a card the model wrote. Citations the database does not hold and unknown related policies are
 * removed (with a warning); what is left is returned in `output`.
 */
export function checkCard(card: CardOutput, context: CardContext): CardCheck {
	const errors: string[] = [];
	const warnings: string[] = [];
	const { front, back } = card;

	const title = textLength(front.title);
	if (title < 8 || title > 18) warnings.push(`標題 ${title} 字，原則是 8–18 字`);
	const scenario = textLength(front.scenario);
	if (scenario < 50 || scenario > 100) warnings.push(`故事 ${scenario} 字，原則是 50–100 字`);
	const stated = new Set(numbersIn(context.body));
	const invented = numbersIn(front.scenario).filter(number => !stated.has(number));
	if (invented.length) errors.push(`故事裡的數字 ${invented.join("、")} 不在新聞原文中`);
	if (!context.frontIllustrations.has(front.illustration)) errors.push(`正面插圖 ${front.illustration} 不在插圖清單中`);
	if (!context.backIllustrations.has(back.illustration)) errors.push(`反面插圖 ${back.illustration} 不在插圖清單中`);
	if (vagueCta.test(back.cta.trim()) || !back.cta.trim()) errors.push(`按鈕文案「${back.cta}」沒有說明能看到什麼`);
	if (!front.title.trim() || !front.scenario.trim() || !back.title.trim() || !back.itemName.trim()) errors.push("卡片缺少標題、故事或道具名稱");

	const recent = context.recent;
	if (recent.some(item => squash(item.title) === squash(front.title))) warnings.push("標題和近期的卡片重複");
	if (recent.some(item => item.frontIllustration === front.illustration && item.backIllustration === back.illustration)) warnings.push("正反面插圖組合和近期的卡片重複");

	if (!back.solutions.length) errors.push("沒有任何解方");
	const solutions = back.solutions.map((solution, index) => {
		const label = `解方 ${index + 1}`;
		if (!context.policies.has(solution.policyId)) errors.push(`${label} 的政策 ID ${solution.policyId} 不存在`);
		const citedIds = solution.citedIds.filter(id => context.citable.has(id));
		const removed = solution.citedIds.filter(id => !context.citable.has(id));
		if (removed.length) warnings.push(`${label} 移除了無法引用的來源 ${removed.join("、")}`);
		if (!citedIds.length) errors.push(`${label} 沒有可引用的官方依據`);
		for (const field of ["problem", "action", "eligibility", "authority"] as const) {
			if (!solution[field].trim()) errors.push(`${label} 缺少 ${field}`);
		}
		return { ...solution, citedIds };
	});
	const relatedPolicyIds = back.relatedPolicyIds.filter(id => context.policies.has(id));
	if (relatedPolicyIds.length < back.relatedPolicyIds.length) warnings.push("移除了不存在的相關政策");

	return { errors, warnings, output: { ...card, back: { ...back, solutions, relatedPolicyIds } } };
}
