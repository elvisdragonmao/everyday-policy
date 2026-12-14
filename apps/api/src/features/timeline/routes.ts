import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { problem } from "../../validation.js";
import { withDailyAnalysis } from "../pages/store.js";
import { approvedCard, todaysCard } from "./pipeline.js";

/** 政策時光機: only approved cards are served. Writing and reviewing them is offline (`pnpm policy timeline`). */
export function registerTimelineRoutes(app: FastifyInstance, db: Pool) {
	app.get("/api/timeline/today", async (_request, reply) => {
		const card = await todaysCard(db);
		if (!card) return problem(reply, 404, "timeline_missing", "今天還沒有時光機卡片");
		return withDailyAnalysis(db, card);
	});
	app.get<{ Params: { id: string } }>("/api/timeline/:id", async (request, reply) => {
		const card = await approvedCard(db, request.params.id);
		if (!card) return problem(reply, 404, "timeline_missing", "找不到這張時光機卡片");
		return withDailyAnalysis(db, card);
	});
}
