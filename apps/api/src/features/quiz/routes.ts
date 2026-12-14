import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { problem } from "../../validation.js";
import { withDailyAnalysis } from "../pages/store.js";
import { approvedQuestion, todaysQuestion } from "./pipeline.js";

/** 每日一政策: only approved questions are served. Writing and reviewing them is offline (`pnpm policy quiz`). */
export function registerQuizRoutes(app: FastifyInstance, db: Pool) {
	app.get("/api/quiz/today", async (_request, reply) => {
		const question = await todaysQuestion(db);
		if (!question) return problem(reply, 404, "quiz_missing", "今天還沒有題目");
		return withDailyAnalysis(db, question);
	});
	app.get<{ Params: { id: string } }>("/api/quiz/:id", async (request, reply) => {
		const question = await approvedQuestion(db, request.params.id);
		if (!question) return problem(reply, 404, "quiz_missing", "找不到這一題");
		return withDailyAnalysis(db, question);
	});
}
