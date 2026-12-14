import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { problem } from "../../validation.js";
import { withDailyAnalysis } from "../pages/store.js";
import { approvedCard, todaysCard } from "./pipeline.js";

/** 人生慘局卡: only approved cards are served. Writing and reviewing them is offline (`pnpm policy cards`). */
export function registerCardRoutes(app: FastifyInstance, db: Pool) {
	app.get("/api/cards/today", async (_request, reply) => {
		const card = await todaysCard(db);
		if (!card) return problem(reply, 404, "card_missing", "今天還沒有卡片");
		return withDailyAnalysis(db, card);
	});
	app.get<{ Params: { id: string } }>("/api/cards/:id", async (request, reply) => {
		const card = await approvedCard(db, request.params.id);
		if (!card) return problem(reply, 404, "card_missing", "找不到這張卡片");
		return withDailyAnalysis(db, card);
	});
}
