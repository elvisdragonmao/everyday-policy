/**
 * 稍後探索: topics to come back to. A topic can be saved while its cards or page are still being made; what is ready is
 * worked out when the list is read, so a saved item never holds a stale status.
 */
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { problem, type ApiModels } from "../../validation.js";
import { currentAccount } from "../accounts/routes.js";
import { isPolicyId, type Catalog } from "../policies/catalog.js";
import { cardWithPhoto } from "../policies/photo-covers.js";
import { readConversation, turnKey, withTransaction } from "./conversations.js";
import { pageId, pagePrefix, readPage } from "./store.js";
import { digestJobs, pageJobs } from "./turn-jobs.js";

type Item = ApiModels["ReadLaterItem"];

async function savedTurn(db: Pool | PoolClient, accountId: string, key: string, lock = false) {
	const [, conversationId, index] = /^chat-([0-9a-f-]{36})-(\d{1,3})$/.exec(key) ?? [];
	const conversation = conversationId && (await readConversation(db, accountId, conversationId, lock));
	const turn = conversation ? conversation.turns[Number(index)] : undefined;
	const page = turn?.generatedPageId ?? (turn?.result.state === "results" ? turn.result.policies[0]?.id : undefined);
	return conversation && turn?.result.plan ? { conversationId: conversation.id, index: Number(index), page, turn, plan: turn.result.plan } : undefined;
}

/** Serialize a save or removal against page completion, even for a stale conversation link. */
async function changeSaved(db: Pool, accountId: string, id: string, save: boolean) {
	async function change(client: Pool | PoolClient, key: string) {
		await client.query(save ? "INSERT INTO app_follow(account_id,policy_key) VALUES ($1,$2) ON CONFLICT DO NOTHING" : "DELETE FROM app_follow WHERE account_id=$1 AND policy_key=$2", [accountId, key]);
		return true;
	}
	if (!id.startsWith("chat-")) return change(db, id);
	return withTransaction(db, async client => {
		const saved = await savedTurn(client, accountId, id, true);
		if (!saved) return false;
		return change(client, saved.page ?? turnKey(saved.conversationId, saved.index));
	});
}

export function registerReadLater(app: FastifyInstance, db: Pool, catalog: Catalog) {
	const pageItem = async (key: string): Promise<Item | undefined> => {
		const page = await readPage(db, catalog, key);
		return page && { key, title: page.policy.title, state: "ready", policy: cardWithPhoto(page.policy) };
	};
	const readItem = async (accountId: string, key: string): Promise<Item | undefined> => {
		if (!key.startsWith("chat-")) return pageItem(key);
		const [, id, index] = /^chat-(.+)-(\d+)$/.exec(key) ?? [];
		// Looked up before the conversation is read: work finished in between is then in what is read.
		const job = id ? (pageJobs.find(accountId, id, Number(index)) ?? digestJobs.find(accountId, id, Number(index))) : undefined;
		const saved = await savedTurn(db, accountId, key);
		if (!saved) return;
		const { turn, plan, conversationId } = saved;
		if (saved.page) return pageItem(saved.page);
		const state = job ? "generating" : turn.digest ? "cards" : "unfinished";
		return { key, title: plan.title, state, conversationId, ...(job?.last?.percent === undefined ? {} : { percent: job.last.percent }) };
	};

	app.get("/api/read-later", async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入");
		const { rows } = await db.query<{ item_key: string }>("SELECT policy_key AS item_key FROM app_follow WHERE account_id=$1 ORDER BY created_at DESC,policy_key", [account.id]);
		const items = new Map<string, Item>();
		for (let i = 0; i < rows.length; i += 8) {
			const batch = await Promise.all(rows.slice(i, i + 8).map(row => readItem(account.id, row.item_key)));
			for (const item of batch) if (item && !items.has(item.key)) items.set(item.key, item);
		}
		return reply.send([...items.values()]);
	});

	type Params = { Params: { id: string } };
	app.get<Params>("/api/following/:id", async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入");
		const { id } = request.params;
		const key = id.startsWith("chat-") ? ((await savedTurn(db, account.id, id))?.page ?? id) : id;
		const result = await db.query("SELECT 1 FROM app_follow WHERE account_id=$1 AND policy_key=$2", [account.id, key]);
		return reply.send({ followed: Boolean(result.rowCount) });
	});

	// Both public URLs refer to the same membership, including for older clients.
	for (const path of ["/api/read-later/:id", "/api/following/:id"]) {
		app.put<Params>(path, async (request, reply) => {
			const account = await currentAccount(db, request);
			if (!account) return problem(reply, 401, "sign_in", "請先登入");
			const { id } = request.params;
			if (!id.startsWith("chat-") && (!(id.startsWith(pagePrefix) ? pageId(id) : isPolicyId(id)) || !(await readPage(db, catalog, id)))) return problem(reply, 404, "policy_missing", "找不到這項政策");
			if (!(await changeSaved(db, account.id, id, true))) return problem(reply, 404, "topic_missing", "找不到這個議題");
			return reply.code(204).send();
		});
		app.delete<Params>(path, async (request, reply) => {
			const account = await currentAccount(db, request);
			if (!account) return problem(reply, 401, "sign_in", "請先登入");
			await changeSaved(db, account.id, request.params.id, false);
			return reply.code(204).send();
		});
	}
}
