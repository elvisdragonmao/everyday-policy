/**
 * 稍後探索: topics to come back to. A topic can be saved while its cards or page are still being made; what is ready is
 * worked out when the list is read, so a saved item never holds a stale status.
 */
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { problem, type ApiModels } from "../../validation.js";
import { currentAccount } from "../accounts/routes.js";
import { isPolicyId, type Catalog } from "../policies/catalog.js";
import { cardWithPhoto } from "../policies/photo-covers.js";
import { readConversation } from "./conversations.js";
import { pageId, pagePrefix, readPage } from "./store.js";
import { digestJobs, pageJobs } from "./turn-jobs.js";

type Item = ApiModels["ReadLaterItem"];

export function turnKey(conversationId: string, turn: number) {
	return `chat-${conversationId}-${turn}`;
}

async function savedTurn(db: Pool, accountId: string, key: string) {
	const [, conversationId, index] = /^chat-([0-9a-f-]{36})-(\d{1,3})$/.exec(key) ?? [];
	const conversation = conversationId && (await readConversation(db, accountId, conversationId));
	const turn = conversation ? conversation.turns[Number(index)] : undefined;
	return conversation && turn?.result.plan ? { conversationId: conversation.id, index: Number(index), turn, plan: turn.result.plan } : undefined;
}

/** Once a turn has its page, that page is what was saved. */
export async function savePageInstead(db: Pool, accountId: string, from: string, page: string) {
	await db.query(
		`WITH saved AS (DELETE FROM app_read_later WHERE account_id=$1 AND item_key=$2 RETURNING created_at)
		INSERT INTO app_read_later (account_id, item_key, created_at) SELECT $1, $3, created_at FROM saved ON CONFLICT DO NOTHING`,
		[accountId, from, page]
	);
}

export function registerReadLater(app: FastifyInstance, db: Pool, catalog: Catalog) {
	const pageItem = async (key: string, pageKey: string): Promise<Item | undefined> => {
		const page = await readPage(db, catalog, pageKey);
		return page && { key, title: page.policy.title, state: "ready", policy: cardWithPhoto(page.policy) };
	};
	const readItem = async (accountId: string, key: string): Promise<Item | undefined> => {
		if (!key.startsWith("chat-")) return pageItem(key, key);
		const [, id, index] = /^chat-(.+)-(\d+)$/.exec(key) ?? [];
		// Looked up before the conversation is read: work finished in between is then in what is read.
		const job = id ? (pageJobs.find(accountId, id, Number(index)) ?? digestJobs.find(accountId, id, Number(index))) : undefined;
		const saved = await savedTurn(db, accountId, key);
		if (!saved) return;
		const { turn, plan, conversationId } = saved;
		if (turn.generatedPageId) return pageItem(key, turn.generatedPageId);
		const state = job ? "generating" : turn.digest ? "cards" : "unfinished";
		return { key, title: plan.title, state, conversationId, ...(job?.last?.percent === undefined ? {} : { percent: job.last.percent }) };
	};

	app.get("/api/read-later", async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入");
		const { rows } = await db.query<{ item_key: string }>("SELECT item_key FROM app_read_later WHERE account_id=$1 ORDER BY created_at DESC, item_key LIMIT 100", [account.id]);
		const items = await Promise.all(rows.map(row => readItem(account.id, row.item_key)));
		return reply.send(items.filter(item => item !== undefined));
	});

	app.put<{ Params: { id: string } }>("/api/read-later/:id", async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入");
		let key = request.params.id;
		if (key.startsWith("chat-")) {
			const saved = await savedTurn(db, account.id, key);
			if (!saved) return problem(reply, 404, "topic_missing", "找不到這個議題");
			key = saved.turn.generatedPageId ?? turnKey(saved.conversationId, saved.index);
		} else if (!(key.startsWith(pagePrefix) ? pageId(key) : isPolicyId(key)) || !(await readPage(db, catalog, key))) {
			return problem(reply, 404, "policy_missing", "找不到這項政策");
		}
		await db.query("INSERT INTO app_read_later (account_id, item_key) VALUES ($1, $2) ON CONFLICT DO NOTHING", [account.id, key]);
		return reply.code(204).send();
	});

	app.delete<{ Params: { id: string } }>("/api/read-later/:id", async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入");
		await db.query("DELETE FROM app_read_later WHERE account_id=$1 AND item_key=$2", [account.id, request.params.id]);
		return reply.code(204).send();
	});
}
