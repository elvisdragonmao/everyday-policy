import type { Pool } from "pg";
import type { ApiModels } from "../../validation.js";
import type { Said } from "./digest.js";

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

/** Store the page generated for one turn, unless the conversation changed meanwhile. */
export async function attachGeneratedPage(db: Pool, accountId: string, previous: Row, pageId: string, turn = previous.turns.length - 1) {
	const { rows } = await db.query<{ revision: number }>(
		`UPDATE app_conversation
		SET turns=jsonb_set(turns, ARRAY[($5::int)::text, 'generatedPageId'], $1::jsonb),
		revision=revision+1, updated_at=now()
		WHERE id=$2 AND account_id=$3 AND revision=$4 AND jsonb_array_length(turns) > $5::int RETURNING revision`,
		[JSON.stringify(pageId), previous.id, accountId, previous.revision, turn]
	);
	return rows[0]?.revision;
}

/**
 * Store the cards written for one turn. They are written in the background, so the conversation may have gained turns
 * or a page since; turns are only ever added, so the cards still belong to this one.
 */
export async function attachDigest(db: Pool, accountId: string, conversationId: string, digest: ApiModels["Digest"], turn: number) {
	const { rows } = await db.query<{ revision: number }>(
		`UPDATE app_conversation
		SET turns=jsonb_set(turns, ARRAY[($4::int)::text, 'digest'], $1::jsonb),
		revision=revision+1, updated_at=now()
		WHERE id=$2 AND account_id=$3 AND jsonb_array_length(turns) > $4::int RETURNING revision`,
		[JSON.stringify(digest), conversationId, accountId, turn]
	);
	return rows[0]?.revision;
}

/** The user's own words behind one turn: its message, and the clarifying exchange that led to it. */
export function wordsFor(turns: Turn[], index: number): Said[] {
	const start = turns.slice(0, index).findLastIndex(turn => turn.result.state !== "clarify") + 1;
	return turns.slice(start, index + 1).map((turn, offset) => {
		const asked = offset ? turns[start + offset - 1]!.result.question?.prompt : undefined;
		return { text: turn.text, ...(asked ? { asked } : {}) };
	});
}

export function analysisContext(turns: Turn[]): ApiModels["AnalysisTurn"][] {
	return turns.slice(-4).flatMap(({ text, standalone, result, digest }) => {
		const cards = digest?.cards.map(card => `${card.title}：${card.text}`) ?? [];
		const said =
			result.question?.prompt ??
			result.answer?.paragraphs.map(paragraph => paragraph.text).join("\n") ??
			([result.plan?.title, ...cards].filter(Boolean).join("\n") || result.reply || result.policies.map(policy => policy.title).join("、"));
		return [
			{ role: "user", text: (standalone ?? text).slice(0, 600) },
			{ role: "assistant", state: result.state, text: said.slice(0, 600) }
		];
	});
}
