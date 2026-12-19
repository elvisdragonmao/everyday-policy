import type { S3Client } from "@aws-sdk/client-s3";
import { isPolicyCategory } from "@everyday-policy/contracts";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { markFailure } from "../../telemetry.js";
import { problem, readModel, type ApiModels } from "../../validation.js";
import { currentAccount } from "../accounts/routes.js";
import { NativeRunError } from "../ai/native.js";
import { pageWithPhoto } from "../policies/photo-covers.js";
import { attachGeneratedPage, readConversation } from "./conversations.js";
import { generateQuestionPage } from "./generate-page.js";
import { registerReactions } from "./reactions.js";
import { pageKey, questionPage } from "./store.js";
import { hasPolicyTopic } from "./topic.js";

/** Pages generating at once across all users: they share one AI account. */
const maxRunning = 2;
/** Pages one account may generate in a rolling 24-hour window. */
const dailyLimit = 100;

export function registerPageRoutes(app: FastifyInstance, db: Pool, photoStorage?: S3Client) {
	const running = new Set<string>();
	registerReactions(app, db, "pages", async id => /^[1-9]\d{0,17}$/.test(id) && questionPage(db, id));

	app.get<{ Params: { id: string } }>("/api/pages/:id", async (request, reply) => {
		const page = await questionPage(db, request.params.id);
		if (!page) return problem(reply, 404, "page_missing", "找不到這個分析頁");
		return reply.send(pageWithPhoto(page));
	});

	/**
	 * Generate a page from an analysis plan. Blocking: the response is a stream of GenerationEvent lines
	 * (application/x-ndjson) ending with `done` (the new page's ID) or `error`. Closing the request cancels it.
	 */
	app.post("/api/pages", { config: { rateLimit: { max: 6, timeWindow: "1 minute" } } }, async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入");
		const submitted = readModel("PageGenerationRequest", request.body);
		if (!submitted) return problem(reply, 400, "plan", "分析範圍有誤，請重新分析");
		const conversation = submitted.conversationId ? await readConversation(db, account.id, submitted.conversationId) : undefined;
		if (submitted.conversationId && !conversation) return problem(reply, 404, "conversation_missing", "找不到這段對話");
		if (conversation && conversation.revision !== submitted.revision) return problem(reply, 409, "conversation_changed", "對話已更新，請重新開啟再試");
		const result = conversation?.turns.at(-1)?.result;
		const plan = conversation ? (result?.state === "generate" ? result.plan : undefined) : submitted;
		if (!plan || !isPolicyCategory(plan.category) || plan.policyIds.some(id => !/^[1-9]\d{0,18}$/.test(id))) return problem(reply, 400, "plan", "分析範圍有誤，請重新分析");
		if (!hasPolicyTopic(plan.title) || !hasPolicyTopic(plan.question)) return problem(reply, 400, "topic_missing", "請先說明你最想了解的政策問題，再開始生成。");
		if (running.has(account.id)) return problem(reply, 409, "generating", "你已經有一頁正在生成");
		if (running.size >= maxRunning) return problem(reply, 429, "busy", "目前生成的人較多，請稍後再試");
		const { rows } = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM question_page WHERE created_by=$1 AND created_at > now() - interval '1 day'", [account.id]);
		if (rows[0]!.count >= dailyLimit) return problem(reply, 429, "daily_limit", `你在過去 24 小時已生成 ${dailyLimit} 頁分析。額度會隨時間逐步恢復，請稍後再試。`);

		running.add(account.id);
		const controller = new AbortController();
		const cancel = () => controller.abort();
		reply.raw.once("close", cancel);
		reply.hijack();
		reply.raw.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no", "x-request-id": request.id });
		let stage: ApiModels["GenerationEvent"]["stage"] = "policies";
		const send = (event: ApiModels["GenerationEvent"]) => {
			stage = event.stage ?? stage;
			if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.write(JSON.stringify(event) + "\n");
		};
		try {
			const id = await generateQuestionPage(db, plan, account.id, { signal: controller.signal, report: send, photoStorage });
			const revision = conversation ? await attachGeneratedPage(db, account.id, conversation, pageKey(id)) : undefined;
			if (conversation && !revision) {
				const errorId = markFailure(reply, "conversation_changed", "checking");
				send({ type: "error", errorId, message: "對話已更新，請重新開啟再試。" });
				return;
			}
			if (!conversation) await db.query("INSERT INTO app_analysis (account_id, title, input, question_page_id) VALUES ($1, $2, 'text', $3)", [account.id, plan.title, id]);
			send({ type: "progress", stage: "checking", percent: 100, message: "完成" });
			send({ type: "done", pageId: pageKey(id), revision });
		} catch (error) {
			if (!controller.signal.aborted) {
				request.log.error({ err: error }, "Page generation failed");
				const messages: Record<NativeRunError["reason"], string> = {
					not_signed_in: "AI 服務尚未登入，請通知管理員。",
					timeout: "AI 生成已逾時，請稍後再試。",
					rate_limit: "生成使用的 AI 服務已達用量上限，請稍後再試。",
					policy_tools_not_authorized: "AI 未能取得政策資料查詢的授權，請通知管理員。",
					schema_rejected: "AI 服務無法接受這次的生成格式，請通知管理員。"
				};
				const errorId = markFailure(reply, error instanceof NativeRunError ? error.reason : "generation_failed", stage);
				send({ type: "error", errorId, message: error instanceof NativeRunError ? messages[error.reason] : "這次沒有生成成功，請再試一次" });
			}
		} finally {
			running.delete(account.id);
			reply.raw.off("close", cancel);
			reply.raw.end();
		}
	});
}
