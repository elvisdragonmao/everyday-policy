import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { problem, readModel, type ApiModels } from "../../validation.js";
import { pageKey, withDailyAnalysis } from "../pages/store.js";
import { approvedQuestion, todaysQuestion } from "./pipeline.js";

const voterCookie = "ep_poll";
const voterId = (value?: string) => (value && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value) ? value : undefined);

function browserVoter(request: FastifyRequest, reply: FastifyReply, secure: boolean) {
	const existing = voterId(request.cookies[voterCookie]);
	if (existing) return existing;
	const id = randomUUID();
	reply.setCookie(voterCookie, id, { path: "/api/quiz", httpOnly: true, sameSite: "lax", secure, maxAge: 365 * 86400 });
	return id;
}

async function readVotes(db: Pool, question: ApiModels["QuizQuestion"], voter?: string): Promise<ApiModels["QuizVoteResult"]> {
	const { rows } = await db.query<{ option_id: string; count: number; selected: boolean }>(
		`SELECT option_id, count(*)::int AS count, bool_or(voter_id=$2::uuid) AS selected
		 FROM quiz_vote WHERE question_id=$1 GROUP BY option_id`,
		[question.id.slice(5), voter ?? null]
	);
	const counts = new Map(rows.map(row => [row.option_id, row]));
	const options = question.options.map(({ optionId }) => ({ optionId, count: counts.get(optionId)?.count ?? 0 }));
	return {
		selected: options.find(({ optionId }) => counts.get(optionId)?.selected)?.optionId,
		total: options.reduce((total, option) => total + option.count, 0),
		options
	};
}

/** Public questions are drawn from the reviewed question bank. Votes are retained per browser. */
export function registerQuizRoutes(app: FastifyInstance, db: Pool, secure: boolean) {
	app.get("/api/quiz/today", async (_request, reply) => {
		const question = await todaysQuestion(db);
		if (!question) return problem(reply, 404, "quiz_missing", "今天還沒有題目");
		return withDailyAnalysis(db, question);
	});
	app.get("/api/quiz/random", async (_request, reply) => {
		const { rows } = await db.query<{ question: ApiModels["QuizQuestion"]; page: string }>(
			`SELECT q.content_json AS question, p.id::text AS page FROM quiz_question q
			 JOIN question_page p ON p.publication_key='daily:quiz-' || q.id
			 WHERE q.status='approved' ORDER BY random() LIMIT 1`
		);
		const entry = rows[0];
		if (!entry) return problem(reply, 404, "quiz_missing", "目前還沒有題目");
		return { ...entry.question, analysisPageId: pageKey(entry.page) };
	});
	app.get<{ Params: { id: string } }>("/api/quiz/:id", async (request, reply) => {
		const question = await approvedQuestion(db, request.params.id);
		if (!question) return problem(reply, 404, "quiz_missing", "找不到這一題");
		return withDailyAnalysis(db, question);
	});
	app.get<{ Params: { id: string } }>("/api/quiz/:id/vote", async (request, reply) => {
		const question = await approvedQuestion(db, request.params.id);
		if (!question) return problem(reply, 404, "quiz_missing", "找不到這一題");
		return readVotes(db, question, browserVoter(request, reply, secure));
	});
	app.put<{ Params: { id: string } }>("/api/quiz/:id/vote", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request, reply) => {
		const vote = readModel("QuizVoteUpdate", request.body);
		const question = await approvedQuestion(db, request.params.id);
		if (!question) return problem(reply, 404, "quiz_missing", "找不到這一題");
		if (!vote || !question.options.some(option => option.optionId === vote.optionId)) return problem(reply, 400, "quiz_option", "請選擇這一題的選項");
		const voter = browserVoter(request, reply, secure);
		await db.query(
			`INSERT INTO quiz_vote (question_id, voter_id, option_id) VALUES ($1,$2,$3)
			 ON CONFLICT (question_id, voter_id) DO UPDATE SET option_id=excluded.option_id`,
			[question.id.slice(5), voter, vote.optionId]
		);
		return readVotes(db, question, voter);
	});
}
