import { searchRequestSchema, type SearchResponse } from "@everyday-policy/contracts";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { embedQuery, hybridSearch, keywordSearch, policySearch } from "./search.js";

export function registerSearchRoutes(app: FastifyInstance, database: Pool, embedEndpoint: string) {
	// POST /api/search — keyword (BM25), hybrid (BM25 + vector, RRF), or policy (rollup to policies).
	// hybrid/policy need the embed sidecar to vectorise the query; if it is down the request degrades
	// to keyword search rather than failing, with `degraded: true` so the UI can say so.
	app.post<{ Reply: SearchResponse }>("/api/search", async (request, reply) => {
		reply.header("cache-control", "no-store");
		const parsed = searchRequestSchema.safeParse(request.body);
		if (!parsed.success) {
			return reply.code(400).send({ query: "", mode: "keyword", degraded: false, hits: [] });
		}
		const { query, mode, limit } = parsed.data;

		if (mode === "keyword") {
			return { query, mode, degraded: false, hits: await keywordSearch(database, query, limit) };
		}

		let vector: number[];
		try {
			vector = await embedQuery(embedEndpoint, query);
		} catch (error) {
			request.log.warn({ err: error }, "embed sidecar unavailable; degrading to keyword search");
			return { query, mode, degraded: true, hits: await keywordSearch(database, query, limit) };
		}

		const hits = mode === "policy" ? await policySearch(database, vector, query, limit) : await hybridSearch(database, vector, query, limit);
		return { query, mode, degraded: false, hits };
	});
}
