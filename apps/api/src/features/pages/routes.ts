import type { S3Client } from "@aws-sdk/client-s3";
import { isPolicyCategory } from "@everyday-policy/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { context, observeTask, progress, record } from "../../diagnostics.js";
import { markFailure } from "../../telemetry.js";
import { problem, readModel, type ApiModels } from "../../validation.js";
import { currentAccount } from "../accounts/routes.js";
import { NativeRunError } from "../ai/native.js";
import { Catalog } from "../policies/catalog.js";
import { pageWithPhoto } from "../policies/photo-covers.js";
import { attachToTurn, readConversation, wordsFor } from "./conversations.js";
import { writeDigest } from "./digest.js";
import { generateQuestionPage } from "./generate-page.js";
import { registerReactions } from "./reactions.js";
import { registerReadLater, savePageInstead, turnKey } from "./read-later.js";
import { pageKey, questionPage, readPage } from "./store.js";
import { hasPolicyTopic } from "./topic.js";
import { digestJobs, pageJobs } from "./turn-jobs.js";

/** Pages generating at once across all users: they share one AI account. */
const maxRunning = 2;
/** Pages one account may generate in a rolling 24-hour window. */
const dailyLimit = 100;
/** Sets of answer cards written at once, across all users and for one account (which may start another after leaving one running). */
const maxDigests = 4;
const maxDigestsPerAccount = 2;

const failureMessages: Record<NativeRunError["reason"], string> = {
	not_signed_in: "AI 服務尚未登入，請通知管理員。",
	api_key: "AI 服務授權失效，請通知管理員。",
	api_unavailable: "AI 服務暫時無法使用，請稍後再試。",
	timeout: "AI 生成已逾時，請稍後再試。",
	rate_limit: "生成使用的 AI 服務已達用量上限，請稍後再試。",
	policy_tools_not_authorized: "AI 未能取得政策資料查詢的授權，請通知管理員。",
	schema_rejected: "AI 服務無法接受這次的生成格式，請通知管理員。"
};

type GenerationEvent = ApiModels["GenerationEvent"];

/**
 * Run long work as a stream of GenerationEvent lines (application/x-ndjson) ending with `done` (carrying what
 * `work` returns) or `error`. `work` returns nothing when the conversation changed meanwhile. Closing the
 * request aborts `signal`.
 */
async function stream(request: FastifyRequest, reply: FastifyReply, work: (signal: AbortSignal, send: (event: GenerationEvent) => void) => Promise<Partial<GenerationEvent> | undefined>) {
	const controller = new AbortController();
	const cancel = () => controller.abort();
	reply.raw.once("close", cancel);
	reply.hijack();
	reply.raw.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no", "x-request-id": request.id });
	let stage: GenerationEvent["stage"] = "policies";
	const send = (event: GenerationEvent) => {
		stage = event.stage ?? stage;
		if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.write(JSON.stringify(event) + "\n");
	};
	try {
		const done = await work(controller.signal, send);
		if (controller.signal.aborted) return;
		if (!done) {
			const errorId = markFailure(reply, "conversation_changed", "checking");
			send({ type: "error", errorId, message: "對話已更新，請重新開啟再試。" });
			return;
		}
		send({ type: "progress", stage: "checking", percent: 100, message: "完成" });
		send({ type: "done", ...done });
	} catch (error) {
		if (!controller.signal.aborted) {
			const errorId = markFailure(reply, error instanceof NativeRunError ? error.reason : "generation_failed", stage, error);
			send({ type: "error", errorId, message: error instanceof NativeRunError ? failureMessages[error.reason] : "這次沒有生成成功，請再試一次" });
		}
	} finally {
		reply.raw.off("close", cancel);
		reply.raw.end();
	}
}

/** Report events and record their stages for the task doing the work; requests that only follow a job do not record them. */
function tracked(report: (event: GenerationEvent) => void, checking = "checking") {
	return (event: GenerationEvent) => {
		if (event.stage) progress(event.stage === "checking" ? checking : event.stage);
		report(event);
	};
}

/** Log a request that joins a job under the ID of the request that started it. */
function joined(task: "digests" | "pages", requestId?: string) {
	const ids = context.getStore();
	if (ids) {
		ids.job_id = requestId;
		ids.task = task;
	}
	record("task_joined", "info", { task });
}

export function registerPageRoutes(app: FastifyInstance, db: Pool, demo: boolean, photoStorage?: S3Client) {
	const running = new Set<string>();
	const catalog = new Catalog(db, demo);
	registerReadLater(app, db, catalog);
	registerReactions(app, db, "pages", async id => /^[1-9]\d{0,17}$/.test(id) && questionPage(db, id));

	app.get<{ Params: { id: string } }>("/api/pages/:id", async (request, reply) => {
		const page = await questionPage(db, request.params.id);
		if (!page) return problem(reply, 404, "page_missing", "找不到這個分析頁");
		return reply.send(pageWithPhoto(page));
	});

	app.addHook("onClose", async () => {
		await Promise.all([digestJobs.stop(), pageJobs.stop()]);
	});

	/** Write the answer cards (懶人包) for one turn of a conversation, or join the job already writing them. Closing the request does not stop it. */
	app.post("/api/digests", { config: { rateLimit: { max: 12, timeWindow: "1 minute" } } }, async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入");
		const submitted = readModel("DigestRequest", request.body);
		if (!submitted) return problem(reply, 400, "turn", "找不到要整理的內容，請重新開啟對話");
		const conversation = await readConversation(db, account.id, submitted.conversationId);
		if (!conversation) return problem(reply, 404, "conversation_missing", "找不到這段對話");
		const running = digestJobs.find(account.id, conversation.id, submitted.turn);
		if (running) {
			joined("digests", running.requestId);
			return stream(request, reply, (signal, send) => digestJobs.follow(running, signal, send));
		}
		if (conversation.revision !== submitted.revision) return problem(reply, 409, "conversation_changed", "對話已更新，請重新開啟再試");
		const turn = conversation.turns[submitted.turn];
		const plan = turn && ["generate", "results"].includes(turn.result.state) ? turn.result.plan : undefined;
		if (!turn || !plan) return problem(reply, 400, "turn", "這則訊息還沒有可以整理的主題");
		if (turn.digest) return problem(reply, 409, "digest_exists", "這則訊息已經整理過了");
		if (digestJobs.count(account.id) >= maxDigestsPerAccount) return problem(reply, 409, "generating", "你還有其他重點正在整理，請稍後再試");
		if (digestJobs.size >= maxDigests) return problem(reply, 429, "busy", "目前使用的人較多，請稍後再試");

		const job = digestJobs.start(
			account.id,
			conversation.id,
			submitted.turn,
			(signal, report) =>
				observeTask("digests", signal, async () => {
					const exact = turn.result.state === "results" ? turn.result.policies[0] : undefined;
					const page = exact && (await readPage(db, catalog, exact.id));
					const digest = await writeDigest(
						db,
						{ plan, messages: wordsFor(conversation.turns, submitted.turn), startingSources: page?.documents.slice(0, 12) },
						{
							signal,
							report: tracked(report, "card_rendering")
						}
					);
					progress("saving");
					const revision = await attachToTurn(db, account.id, conversation.id, submitted.turn, { digest });
					return revision ? { digest, revision } : undefined;
				}),
			undefined,
			request.id
		);
		return stream(request, reply, (signal, send) => digestJobs.follow(job, signal, send));
	});

	/** Generate a page from an analysis plan, when the user asks for the full analysis, or join the job already making it. For a conversation turn, closing the request does not stop it. */
	app.post("/api/pages", { config: { rateLimit: { max: 6, timeWindow: "1 minute" } } }, async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入");
		const submitted = readModel("PageGenerationRequest", request.body);
		if (!submitted) return problem(reply, 400, "plan", "分析範圍有誤，請重新分析");
		const conversation = submitted.conversationId ? await readConversation(db, account.id, submitted.conversationId) : undefined;
		if (submitted.conversationId && !conversation) return problem(reply, 404, "conversation_missing", "找不到這段對話");
		const index = submitted.turn ?? (conversation?.turns.length ?? 0) - 1;
		const current = conversation && pageJobs.find(account.id, conversation.id, index);
		if (current) {
			joined("pages", current.requestId);
			return stream(request, reply, (signal, send) => pageJobs.follow(current, signal, send));
		}
		if (conversation && conversation.revision !== submitted.revision) return problem(reply, 409, "conversation_changed", "對話已更新，請重新開啟再試");
		const turn = conversation?.turns[index];
		const plan = conversation ? (turn?.result.state === "generate" ? turn.result.plan : undefined) : submitted;
		if (!plan || !isPolicyCategory(plan.category) || plan.policyIds.some(id => !/^[1-9]\d{0,18}$/.test(id))) return problem(reply, 400, "plan", "分析範圍有誤，請重新分析");
		if (!hasPolicyTopic(plan.title) || !hasPolicyTopic(plan.question)) return problem(reply, 400, "topic_missing", "請先說明你最想了解的政策問題，再開始生成。");
		if (turn?.generatedPageId) return problem(reply, 409, "page_exists", "這則訊息已經有分析頁了");
		const { rows } = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM question_page WHERE created_by=$1 AND created_at > now() - interval '1 day'", [account.id]);
		if (rows[0]!.count >= dailyLimit) return problem(reply, 429, "daily_limit", `你在過去 24 小時已生成 ${dailyLimit} 頁分析。額度會隨時間逐步恢復，請稍後再試。`);
		// Nothing is awaited between these checks and the start, so two requests cannot both pass.
		if (running.has(account.id) || pageJobs.count(account.id)) return problem(reply, 409, "generating", "你還有一頁分析正在生成，完成後再試");
		if (running.size + pageJobs.size >= maxRunning) return problem(reply, 429, "busy", "目前生成的人較多，請稍後再試");

		if (conversation) {
			const job = pageJobs.start(
				account.id,
				conversation.id,
				index,
				(signal, report) =>
					observeTask("pages", signal, async () => {
						const id = pageKey(await generateQuestionPage(db, plan, account.id, { signal, report: tracked(report), photoStorage, startingSources: turn?.digest?.documents }));
						progress("saving");
						const revision = await attachToTurn(db, account.id, conversation.id, index, { generatedPageId: id });
						if (!revision) return;
						await savePageInstead(db, account.id, turnKey(conversation.id, index), id);
						return { pageId: id, revision };
					}),
				undefined,
				request.id
			);
			return stream(request, reply, (signal, send) => pageJobs.follow(job, signal, send));
		}

		running.add(account.id);
		try {
			await stream(request, reply, (signal, send) =>
				observeTask("pages", signal, async () => {
					const id = await generateQuestionPage(db, plan, account.id, { signal, report: tracked(send), photoStorage });
					progress("saving");
					await db.query("INSERT INTO app_analysis (account_id, title, input, question_page_id) VALUES ($1, $2, 'text', $3)", [account.id, plan.title, id]);
					return { pageId: pageKey(id) };
				})
			);
		} finally {
			running.delete(account.id);
		}
	});
}
