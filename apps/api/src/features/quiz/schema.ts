import { lifeDomains, policyStatuses, quizTypeCodes } from "@everyday-policy/contracts";
import { z } from "zod";

const text = (max: number) => z.string().max(max);

/** A cited ID: a source's numeric ID or "law-<id>", exactly as the evidence and tools give it. */
const citation = z.string().regex(/^(?:\d{1,19}|law-\d{1,19})$/);
const policyId = z.string().regex(/^\d{1,19}$/);

/**
 * What the model returns for one policy (prompts/quiz-question.md). Option IDs (A–D) are given by the
 * server in the order written; names, URLs and sources come from the database, not from here.
 */
export const quizOutputSchema = z.object({
	status: z.enum(["ok", "rejected"]),
	rejectionReason: text(120),
	lifeDomain: z.enum(lifeDomains),
	secondaryDomains: z.array(z.enum(lifeDomains)).max(2),
	questionType: z.enum(quizTypeCodes as [string, ...string[]]),
	policyStatus: z.enum(policyStatuses),
	statusNote: text(120),
	statusCitedIds: z.array(citation).max(3),
	scenario: text(120),
	question: text(60),
	options: z
		.array(
			z.object({
				text: text(40),
				feedback: z.object({
					title: text(40),
					policyExplanation: text(240),
					everydayRelevance: text(160),
					suggestedActionOrTradeoff: text(160),
					illustration: text(40),
					relatedPolicyIds: z.array(policyId).max(3),
					citedIds: z.array(citation).max(4)
				})
			})
		)
		.max(4),
	hasCorrectAnswer: z.boolean(),
	/** The correct option's letter (A for the first option), or "" when there is none. */
	correctOptionId: z.enum(["", "A", "B", "C", "D"])
});

export type QuizOutput = z.infer<typeof quizOutputSchema>;

/** Statuses a question moves through; see db/migrations/0022_quiz_question.sql. */
export const quizStatuses = ["candidate", "rejected", "pending_review", "approved"] as const;
export type QuizStatus = (typeof quizStatuses)[number];

/** prompts/quiz.json: which policies may be selected, the window for 「近期題目」, the banned titles and the illustration library. */
const illustration = z.object({ key: z.string().regex(/^[a-z-]{2,40}$/), label: z.string().min(1).max(20), object: z.string().min(1).max(120) });
export const quizSettingsSchema = z.object({
	selection: z.object({ minOwnChars: z.number().int().min(200).max(50000), excludeNames: z.array(z.string().min(1)) }),
	recentDays: z.number().int().min(1).max(365),
	bannedTitles: z.array(z.string().min(1)),
	illustrations: z.object({ items: z.array(illustration).min(1), style: z.string().min(1) })
});

export type QuizSettings = z.infer<typeof quizSettingsSchema>;
