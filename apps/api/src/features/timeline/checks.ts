/**
 * What a program can check on a 政策時光機 card (prompts/timeline-card.md). Errors send the card back to the
 * model once, then reject it; warnings are shown to the reviewer.
 */
import type { EventDates, HistoryEntry } from "./history.js";
import type { TimelineOutput } from "./schema.js";

export type TimelineContext = {
	history: HistoryEntry[];
	/** Typed dates from official documents that identify the selected event. */
	documentDates: EventDates;
	lawAbandoned: boolean;
	policies: Set<string>;
	citable: Set<string>;
	illustrations: Set<string>;
	recent: { title: string; event: string }[];
};

export type TimelineCheck = { errors: string[]; warnings: string[]; output: TimelineOutput };

const length = (text: string) => [...text.replace(/\s+/g, "")].length;

export function checkTimeline(card: TimelineOutput, context: TimelineContext): TimelineCheck {
	const errors: string[] = [];
	const warnings: string[] = [];
	const { event, home, story, policyStatus } = card;

	const entry = context.history.find(item => item.no === event.historyEntry);
	if (!entry) errors.push(`沿革中沒有第 ${event.historyEntry} 筆`);
	for (const [key, label] of [
		["passed", "三讀通過日"],
		["promulgated", "公布日"],
		["effective", "施行日"]
	] as const) {
		const value = event[key];
		if (entry && value && !entry.eventDates[key].includes(value) && !context.documentDates[key].includes(value)) {
			errors.push(`${label} ${value} 缺少本次事件的對應依據`);
		}
	}
	if (!event.promulgated && !event.effective) errors.push("沒有公布日也沒有施行日");
	if (event.type === "施行" && !event.effective) errors.push("施行事件缺少施行日");

	if (!context.illustrations.has(home.illustration)) errors.push(`插圖 ${home.illustration} 不在插圖清單中`);
	if (!home.title.trim() || !home.summary.trim() || !story.eventTitle.trim()) errors.push("缺少標題、摘要或事件標題");
	const summary = length(home.summary);
	if (summary < 40 || summary > 70) warnings.push(`首頁摘要 ${summary} 字，規格是 40–70 字`);
	const title = length(home.title);
	if (title < 8 || title > 20) warnings.push(`首頁標題 ${title} 字，原則是 8–20 字`);

	if (policyStatus.status === "現行" && context.lawAbandoned) errors.push("法規已廢止，卻標示為現行");
	if (event.type === "廢止" && !context.lawAbandoned) warnings.push("事件類型是廢止，但法規目前仍為現行，請確認是哪些條文廢止");

	const cite = (ids: string[], label: string) => {
		const kept = ids.filter(id => context.citable.has(id));
		const removed = ids.filter(id => !context.citable.has(id));
		if (removed.length) warnings.push(`${label}移除了無法引用的來源 ${removed.join("、")}`);
		if (!kept.length) errors.push(`${label}沒有可引用的官方依據`);
		return kept;
	};
	const before = { ...story.before, citedIds: cite(story.before.citedIds, "「以前的生活」") };
	const change = { ...story.change, citedIds: cite(story.change.citedIds, "「歷史上的改變」") };
	const now = { ...story.now, citedIds: cite(story.now.citedIds, "「與現在的關係」") };
	for (const [label, part] of [
		["以前的生活", before],
		["歷史上的改變", change],
		["與現在的關係", now]
	] as const) {
		if (!part.text.trim()) errors.push(`缺少「${label}」`);
	}
	const statusIds = policyStatus.citedIds.filter(id => context.citable.has(id));
	if (!statusIds.length) warnings.push("政策狀態沒有可引用的依據");

	const relatedPolicies = card.relatedPolicies.filter(item => context.policies.has(item.policyId));
	if (relatedPolicies.length < card.relatedPolicies.length) warnings.push("移除了不存在的相關政策");

	if (context.recent.some(item => item.title === home.title)) warnings.push("首頁標題和近期的卡片重複");
	if (context.recent.some(item => item.event === event.name)) warnings.push("事件和近期的卡片重複");

	return {
		errors,
		warnings,
		output: { ...card, story: { ...story, before, change, now }, policyStatus: { ...policyStatus, citedIds: statusIds }, relatedPolicies }
	};
}
