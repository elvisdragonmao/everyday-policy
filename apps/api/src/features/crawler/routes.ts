import type { CrawlerDryRun } from "@everyday-policy/contracts";
import type { FastifyInstance } from "fastify";

export function registerCrawlerRoutes(app: FastifyInstance) {
	// Dry-run entry shared with the homepage "試跑爬蟲" button: a fixed empty result that sends no
	// request and writes nothing. Real crawling lives in the Python crawler package.
	app.post<{ Reply: CrawlerDryRun }>("/api/crawler/dry-run", async () => ({ mode: "dry-run", fetched: 0 }));
}
