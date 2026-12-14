import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { problem, readModel, type ApiModels } from "../../validation.js";
import { currentAccount } from "../accounts/routes.js";

export function registerReactions(app: FastifyInstance, db: Pool, kind: "pages" | "policies", exists: (id: string) => Promise<unknown>) {
	const table = kind === "pages" ? "app_question_reaction" : "app_policy_reaction";
	const column = kind === "pages" ? "page_id" : "policy_id";
	const path = `/api/${kind}/:id/reaction`;
	const missing = kind === "pages" ? ["page_missing", "找不到這個分析頁"] : ["policy_missing", "找不到這項政策"];

	app.get<{ Params: { id: string } }>(path, async (request, reply) => {
		const { id } = request.params;
		reply.header("cache-control", "private, no-store");
		if (!(await exists(id))) return problem(reply, 404, missing[0]!, missing[1]!);
		const account = await currentAccount(db, request);
		if (!account) return reply.send({});
		const { rows } = await db.query<{ reaction: ApiModels["PolicyReaction"] }>(`SELECT reaction FROM ${table} WHERE account_id=$1 AND ${column}=$2`, [account.id, id]);
		return reply.send({ reaction: rows[0]?.reaction });
	});

	app.put<{ Params: { id: string } }>(path, async (request, reply) => {
		const account = await currentAccount(db, request);
		if (!account) return problem(reply, 401, "sign_in", "請先登入");
		const { id } = request.params;
		const update = readModel("ReactionUpdate", request.body);
		if (!update) return problem(reply, 400, "reaction", "無法更新回應");
		if (!(await exists(id))) return problem(reply, 404, missing[0]!, missing[1]!);
		if (update.reaction === "clear") await db.query(`DELETE FROM ${table} WHERE account_id=$1 AND ${column}=$2`, [account.id, id]);
		else
			await db.query(`INSERT INTO ${table} (account_id,${column},reaction) VALUES ($1,$2,$3) ON CONFLICT (account_id,${column}) DO UPDATE SET reaction=EXCLUDED.reaction`, [
				account.id,
				id,
				update.reaction
			]);
		return reply.code(204).send();
	});
}
