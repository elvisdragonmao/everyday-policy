import { z } from "zod";

export const healthSchema = z.object({
	status: z.enum(["ok", "unavailable"])
});

export const crawlerDryRunSchema = z.object({
	mode: z.literal("dry-run"),
	fetched: z.literal(0)
});

export type Health = z.infer<typeof healthSchema>;
export type CrawlerDryRun = z.infer<typeof crawlerDryRunSchema>;

export { isPolicyCategory, policyCategories, type PolicyCategory } from "./categories.js";
export { crisisTypeCodes, crisisTypes, lifeDomains, solutionTypes, type CrisisType, type LifeDomain, type SolutionType } from "./crisis.js";
export type { components, paths } from "./generated/api.js";
export { default as apiSpecification } from "./generated/openapi.json" with { type: "json" };
export { policyStatuses, quizTypeCodes, quizTypes, type PolicyStatus, type QuizType } from "./quiz.js";
export { pageSections, sectionAnchor, type PageSection, type SectionKind } from "./sections.js";
