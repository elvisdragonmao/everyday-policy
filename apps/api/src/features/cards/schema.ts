import { crisisTypeCodes, lifeDomains, solutionTypes } from "@everyday-policy/contracts";
import { z } from "zod";

const text = (max: number) => z.string().max(max);

/**
 * What the screening model returns for one news story (prompts/crisis-screen.md, steps 1–3). Every fact
 * carries the sentence it came from, so the server can check it against the story.
 */
export const screeningSchema = z.object({
	suitable: z.boolean(),
	rejectionReason: text(120),
	event: text(160),
	affected: text(60),
	cause: text(120),
	losses: z.array(text(80)).max(4),
	consequences: z.array(text(80)).max(4),
	rightsIssues: z.array(text(80)).max(4),
	verifiedFacts: z.array(z.object({ fact: text(100), quote: text(160) })).max(6),
	unverifiedClaims: z.array(text(120)).max(4),
	lifeDomain: z.enum(lifeDomains),
	crisisType: z.enum(crisisTypeCodes as [string, ...string[]]),
	secondaryTags: z.array(text(20)).max(3),
	coreProblem: text(60),
	remedyNeeds: z.array(text(40)).max(3)
});

export type Screening = z.infer<typeof screeningSchema>;

/** A cited ID: a source's numeric ID or "law-<id>", exactly as the tools return it. */
const citation = z.string().regex(/^(?:\d{1,19}|law-\d{1,19})$/);

/** What the card model returns (prompts/crisis-card.md, steps 4–8). Names, URLs and sources come from the database, not from here. */
export const cardOutputSchema = z.object({
	status: z.enum(["ok", "rejected"]),
	rejectionReason: text(120),
	front: z.object({
		title: text(30),
		scenario: text(200),
		consequences: z.array(text(60)).max(3),
		adaptedDetails: z.array(text(60)).max(4),
		illustration: text(40)
	}),
	back: z.object({
		itemName: text(20),
		title: text(40),
		illustration: text(40),
		solutions: z
			.array(
				z.object({
					problem: text(40),
					policyId: z.string().regex(/^\d{1,19}$/),
					solutionType: z.enum(solutionTypes),
					action: text(160),
					eligibility: text(160),
					limitations: text(160),
					authority: text(80),
					citedIds: z.array(citation).max(4)
				})
			)
			.max(3),
		cta: text(30),
		relatedPolicyIds: z.array(z.string().regex(/^\d{1,19}$/)).max(4)
	})
});

export type CardOutput = z.infer<typeof cardOutputSchema>;

/** Statuses a card moves through; see db/migrations/0021_crisis_card.sql. */
export const cardStatuses = ["screened_out", "candidate", "rejected", "pending_review", "approved"] as const;
export type CardStatus = (typeof cardStatuses)[number];

/** prompts/crisis-card.json: the prefilter, the window for 「近期卡片」 and the illustration library. */
const illustration = z.object({ key: z.string().regex(/^[a-z-]{2,40}$/), label: z.string().min(1).max(20), object: z.string().min(1).max(120) });
export const cardSettingsSchema = z.object({
	prefilter: z.object({ sections: z.array(z.string()).min(1), keywords: z.array(z.string().min(1)).min(1), exclude: z.array(z.string().min(1)) }),
	recentDays: z.number().int().min(1).max(365),
	screenBodyChars: z.number().int().min(500).max(20000),
	illustrations: z.object({ front: z.array(illustration).min(1), back: z.array(illustration).min(1), frontStyle: z.string().min(1), backStyle: z.string().min(1) })
});

export type CardSettings = z.infer<typeof cardSettingsSchema>;
