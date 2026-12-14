import { lifeDomains } from "@everyday-policy/contracts";
import { z } from "zod";

const text = (max: number) => z.string().max(max);
/** A cited ID: a source's numeric ID or "law-<id>", exactly as the evidence and tools give it. */
const citation = z.string().regex(/^(?:\d{1,19}|law-\d{1,19})$/);
/** An ISO date, or "" when the sources do not give one (never estimated). */
const date = z.string().regex(/^(?:\d{4}-\d{2}-\d{2})?$/);
const section = z.object({ text: text(300), citedIds: z.array(citation).max(4) });

export const eventTypes = ["制定", "修正", "廢止", "施行"] as const;
export const timelineStatuses = ["現行", "已修正", "已廢止", "已通過未施行"] as const;
export const relations = ["取代", "延續", "依據", "相關"] as const;

/** What the model returns for one law's history (prompts/timeline-card.md). Names, URLs and sources come from the database. */
export const timelineOutputSchema = z.object({
	status: z.enum(["ok", "rejected"]),
	rejectionReason: text(120),
	lifeDomain: z.enum(lifeDomains),
	secondaryTags: z.array(text(20)).max(3),
	event: z.object({
		name: text(60),
		type: z.enum(eventTypes),
		/** The history entry (its number in the law's 沿革) the event comes from. */
		historyEntry: z.number().int().min(0).max(200),
		passed: date,
		promulgated: date,
		effective: date,
		dateNote: text(120)
	}),
	home: z.object({ title: text(30), summary: text(120), illustration: text(40) }),
	story: z.object({ eventTitle: text(40), before: section, change: section, now: section }),
	policyStatus: z.object({ status: z.enum(timelineStatuses), note: text(160), citedIds: z.array(citation).max(3) }),
	relatedPolicies: z.array(z.object({ policyId: z.string().regex(/^\d{1,19}$/), relation: z.enum(relations) })).max(4)
});

export type TimelineOutput = z.infer<typeof timelineOutputSchema>;

/** Statuses a card moves through; see db/migrations/0025_timeline_card.sql. */
export const cardStatuses = ["candidate", "rejected", "pending_review", "approved"] as const;
export type TimelineCardStatus = (typeof cardStatuses)[number];

/** prompts/timeline.json: the window for 「近期卡片」 and the illustration library. */
const illustration = z.object({ key: z.string().regex(/^[a-z-]{2,40}$/), label: z.string().min(1).max(20), object: z.string().min(1).max(120) });
export const timelineSettingsSchema = z.object({
	recentDays: z.number().int().min(1).max(365),
	illustrations: z.object({ items: z.array(illustration).min(1), style: z.string().min(1) })
});

export type TimelineSettings = z.infer<typeof timelineSettingsSchema>;
