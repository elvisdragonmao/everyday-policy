import { z } from "zod";

export const healthSchema = z.object({
	status: z.enum(["ok", "unavailable"])
});

export const crawlerDryRunSchema = z.object({
	mode: z.literal("dry-run"),
	fetched: z.literal(0)
});

export const searchModeSchema = z.enum(["keyword", "hybrid", "policy"]);

export const searchRequestSchema = z.object({
	query: z.string().trim().min(1).max(200),
	mode: searchModeSchema.default("keyword"),
	limit: z.coerce.number().int().min(1).max(50).default(10)
});

export const linkRefSchema = z.object({ label: z.string(), link: z.string().nullable() });

export const searchHitSchema = z.object({
	ownerType: z.string(),
	// chunk.owner_id is bigint, which pg serialises as a string; coerce so the client accepts it.
	ownerId: z.coerce.number().int(),
	seq: z.number().int(),
	score: z.number(),
	label: z.string(),
	text: z.string(),
	// Link to the result's own source document (the policy hub, the source page, or the law on 全國法規),
	// so a result is clickable through to the original. Null when no URL is known.
	link: z.string().nullable(),
	// For policy mode, the document the match actually came from and that links back to the policy
	// (a source attached via policy_source) — what makes the result explainable. Null when the policy
	// matched on its own summary, or in keyword/hybrid mode.
	evidence: z.object({ ownerType: z.string(), label: z.string(), link: z.string().nullable() }).nullable(),
	// For a policy result, every law (policy_law) and source (policy_source) that links back to it —
	// the full attribution from the knowledge graph, each clickable. Null in keyword/hybrid mode.
	attribution: z
		.object({
			laws: z.array(linkRefSchema),
			sources: z.array(linkRefSchema)
		})
		.nullable()
});

export const searchResponseSchema = z.object({
	query: z.string(),
	mode: searchModeSchema,
	// true when a hybrid/policy request fell back to keyword because the embed sidecar was unreachable
	degraded: z.boolean(),
	hits: z.array(searchHitSchema)
});

export type Health = z.infer<typeof healthSchema>;
export type CrawlerDryRun = z.infer<typeof crawlerDryRunSchema>;
export type SearchMode = z.infer<typeof searchModeSchema>;
export type SearchRequest = z.infer<typeof searchRequestSchema>;
export type SearchHit = z.infer<typeof searchHitSchema>;
export type SearchResponse = z.infer<typeof searchResponseSchema>;
