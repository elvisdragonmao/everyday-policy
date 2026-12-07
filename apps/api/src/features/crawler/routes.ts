import type { CrawlerDryRun } from "@everyday-policy/contracts";
import type { FastifyInstance } from "fastify";

export function registerCrawlerRoutes(app: FastifyInstance) {
	// The API returns a fixed dry-run result. Real crawling lives in the Python crawler package.
	app.post<{ Reply: CrawlerDryRun }>("/api/crawler/dry-run", async () => ({ mode: "dry-run", fetched: 0 }));
}
