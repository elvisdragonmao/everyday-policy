import type { Pool } from "pg";
import type { ApiModels } from "../../validation.js";

type Turn = ApiModels["ConversationTurn"];
type Row = { id: string; parent_id: string | null; title: string; turns: Turn[]; revision: number };

const conversationIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function readConversation(db: Pool, accountId: string, id: string) {
	if (!conversationIdPattern.test(id)) return;
	const { rows } = await db.query<Row>("SELECT id, parent_id, title, turns, revision FROM app_conversation WHERE id=$1 AND account_id=$2", [id, accountId]);
	return rows[0];
}

/** A saved transcript holds text and result metadata. Attachment bytes live only in the active browser view. */
export async function saveTurn(db: Pool, accountId: string, previous: Row | undefined, prefix: Turn[], next: Turn, fork: boolean, input: "text" | "voice") {
	const turns = JSON.stringify([...prefix, next]);
	if (previous && !fork) {
		const { rows } = await db.query<Pick<Row, "id" | "revision">>(
			"UPDATE app_conversation SET turns=$1, revision=revision+1, updated_at=now() WHERE id=$2 AND account_id=$3 AND revision=$4 RETURNING id, revision",
			[turns, previous.id, accountId, previous.revision]
		);
		return rows[0];
	}
	const first = ((fork ? next.text : prefix[0]?.text) ?? next.text).replace(/\s+/g, " ").trim().slice(0, 75);
	const { rows } = await db.query<Pick<Row, "id" | "revision">>(
		`WITH counted AS (
			UPDATE app_account SET analysis_count=analysis_count+1, voice_count=voice_count+$5 WHERE id=$1 RETURNING id
		)
		INSERT INTO app_conversation (account_id,parent_id,title,turns) SELECT id,$2,$3,$4 FROM counted RETURNING id, revision`,
		[accountId, fork ? previous?.id : null, first || "政策對話", turns, Number(input === "voice")]
	);
	return rows[0];
}

export async function attachGeneratedPage(db: Pool, accountId: string, previous: Row, pageId: string) {
	const { rows } = await db.query<{ revision: number }>(
		`UPDATE app_conversation
		SET turns=jsonb_set(turns, ARRAY[(jsonb_array_length(turns)-1)::text, 'generatedPageId'], to_jsonb($1::text)),
		revision=revision+1, updated_at=now()
		WHERE id=$2 AND account_id=$3 AND revision=$4 RETURNING revision`,
		[pageId, previous.id, accountId, previous.revision]
	);
	return rows[0]?.revision;
}

export function analysisContext(turns: Turn[]): ApiModels["AnalysisTurn"][] {
	return turns.slice(-4).flatMap(({ text, result }) => [
		{ role: "user", text: text.slice(0, 600) },
		{ role: "assistant", state: result.state, text: (result.question?.prompt ?? result.plan?.title ?? result.reply ?? result.policies.map(policy => policy.title).join("、")).slice(0, 600) }
	]);
}
