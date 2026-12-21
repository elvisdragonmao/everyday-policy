import { policyCategories } from "@everyday-policy/contracts";
import { z } from "zod";

/** A cited ID: a source's numeric ID or "law-<id>", exactly as the tools return it. */
const citation = z.string().regex(/^(?:\d{1,19}|law-\d{1,19})$/);
const sourceIds = z.array(citation).min(1).max(6);
const paragraph = z.object({ text: z.string().min(1).max(400), sourceIds });

export const chartKinds = ["bar", "line", "pie", "scatter", "gauge", "funnel", "radar"] as const;
const chart = z.object({
	xAxisLabel: z.string().min(1).max(24).optional(),
	kind: z.enum([...chartKinds, "distribution", "metric"]),
	title: z.string().min(1).max(60),
	headline: z.string().max(40).optional(),
	subtitle: z.string().max(120).optional(),
	unit: z.string().max(30).optional(),
	scope: z.string().max(40).optional(),
	period: z.string().max(40).optional(),
	points: z
		.array(z.object({ label: z.string().min(1).max(30), xValue: z.number().optional(), value: z.number(), displayValue: z.string().max(20).optional() }))
		.min(1)
		.max(24),
	sourceIds
});

/**
 * What the generation model returns. The server turns it into a PolicyPage: it builds `documents` from the
 * cited IDs (titles and URLs come from the database, never from the model) and checks every citation,
 * chart value and related policy.
 */
export const generatedPageSchema = z.object({
	coverQueries: z.array(z.string().max(75)).max(3).optional(),
	coverCategories: z.array(z.string().max(100)).max(2).optional(),
	title: z.string().min(1).max(60),
	category: z.enum(policyCategories),
	summary: z.array(paragraph).min(1).max(4),
	background: z.array(paragraph).max(6),
	backgroundCharts: z.array(chart).max(3),
	schemes: z
		.array(
			z.object({
				title: z.string().min(1).max(60),
				state: z.string().min(1).max(20),
				description: z.string().min(1).max(500),
				steps: z.array(z.object({ title: z.string().min(1).max(30), detail: z.string().max(200).optional(), date: z.string().max(30).optional(), current: z.boolean().optional() })).max(8),
				sourceIds
			})
		)
		.max(6),
	relatedPolicyIds: z.array(z.string().regex(/^\d{1,19}$/)).max(6)
});

export type GeneratedPage = z.infer<typeof generatedPageSchema>;

/**
 * The longest lines a card can still show (card-canvas.ts): point and detail may then take two rows. The prompt asks
 * for less. These are loose on purpose: a longer line makes the model rewrite the whole answer, and after five rewrites the answer is lost.
 */
export const cardLength = { topic: 14, figure: 11, point: 22, detail: 28 };

/** What a drawing run returns (prompts/card-draw.md): the ID check_card gave the layout that passed, not the layout again. */
export const cardDrawSchema = z.object({ layoutId: z.string().regex(/^L\d{1,3}$/) });

/**
 * Answer cards (prompts/digest.md): the words of each card are the four lines shown on it.
 * `general` and `evidence` come first so the model writes down what the sources say before it writes a card; they are not shown.
 */
export function digestSchema(cards: number) {
	return z.object({
		general: z.string().max(600),
		cards: z
			.array(
				z.object({
					evidence: z.string().max(800),
					visual: z.enum([...chartKinds, "icon", "pictogram", "steps", "timeline", "comparison", "duration"]).optional(),
					iconQuery: z.string().max(50).optional(),
					topic: z.string().min(1).max(cardLength.topic),
					figure: z.string().min(1).max(cardLength.figure),
					point: z.string().min(1).max(cardLength.point),
					detail: z.string().max(cardLength.detail),
					sourceIds
				})
			)
			.max(cards),
		note: z.string().max(120)
	});
}

export type GeneratedDigest = z.infer<ReturnType<typeof digestSchema>>;

/** A message after a completed answer: answered from the page, or rewritten to stand alone (prompts/follow-up.md). */
export const followUpSchema = z.object({
	kind: z.enum(["answer", "new"]),
	paragraphs: z.array(z.object({ text: z.string().min(1).max(300), sections: z.array(z.string().max(30)).max(6) })).max(4),
	message: z.string().max(300)
});

export type FollowUp = z.infer<typeof followUpSchema>;

/** The scope estimate analysis asks the model for (page-generation.md, sections 2-7). */
export const scopeSchema = z.object({
	reply: z.string().max(150),
	relevant: z.boolean(),
	normalizedIssue: z.string().max(120),
	title: z.string().max(60),
	aspect: z.string().max(80),
	intent: z.enum(["specific", "overview", "unspecified"]),
	intentConfidence: z.number().min(0).max(1),
	dimensions: z.object({
		breadth: z.number().int().min(0).max(4),
		ambiguity: z.number().int().min(0).max(4),
		jurisdiction: z.number().int().min(0).max(4),
		audience: z.number().int().min(0).max(4),
		mechanism: z.number().int().min(0).max(4),
		time: z.number().int().min(0).max(4)
	}),
	clusters: z.array(z.object({ name: z.string().max(40), cost: z.number().int().min(1).max(3), policyIds: z.array(z.string().max(20)).max(8) })).max(10),
	duplicateOf: z.string().max(30),
	matchingPageIds: z.array(z.string().max(30)).max(3),
	clarification: z.object({
		focus: z.enum(["subject", "aspect", "detail"]).optional(),
		repeated: z.boolean().optional(),
		question: z.string().max(80),
		options: z.array(z.string().max(30)).max(5),
		expectedReduction: z.number().min(0).max(1)
	}),
	category: z.enum(policyCategories),
	assumptions: z.array(z.string().max(80)).max(3)
});

export type ScopeEstimate = z.infer<typeof scopeSchema>;

/** JSON Schema for the CLIs' structured output: a plain object, without zod's $schema marker. */
export function jsonSchema(schema: z.ZodType) {
	const { $schema: _, ...rest } = z.toJSONSchema(schema, { target: "draft-7" }) as Record<string, unknown>;
	return rest;
}
