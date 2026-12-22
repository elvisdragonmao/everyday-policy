import type { Pool, PoolClient } from "pg";
import type { ApiModels } from "../../validation.js";
import type { Said } from "./digest.js";

type Turn = ApiModels["ConversationTurn"];
type Row = { id: string; parent_id: string | null; title: string; turns: Turn[]; revision: number };

const conversationIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function readConversation(db: Pool | PoolClient, accountId: string, id: string, lock = false) {
	if (!conversationIdPattern.test(id)) return;
	const { rows } = await db.query<Row>("SELECT id, parent_id, title, turns, revision FROM app_conversation WHERE id=$1 AND account_id=$2" + (lock ? " FOR UPDATE" : ""), [id, accountId]);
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

export function turnKey(conversationId: string, turn: number) {
	return `chat-${conversationId}-${turn}`;
}

type Image = ApiModels["AnalysisImage"];

export async function saveImage(db: Pool, accountId: string, image: Image) {
	const { rows } = await db.query<{ id: string }>("INSERT INTO app_conversation_image (account_id,content_type,data) VALUES ($1,$2,$3) RETURNING id::text", [
		accountId,
		image.contentType,
		Buffer.from(image.base64, "base64")
	]);
	return rows[0]!.id;
}

export async function readImage(db: Pool, accountId: string, id: string) {
	if (!conversationIdPattern.test(id)) return;
	const { rows } = await db.query<{ content_type: Image["contentType"]; data: Buffer }>("SELECT content_type, data FROM app_conversation_image WHERE id=$1 AND account_id=$2", [id, accountId]);
	return rows[0];
}

export async function forgetImage(db: Pool, accountId: string, id: string) {
	await db.query("DELETE FROM app_conversation_image WHERE id=$1 AND account_id=$2", [id, accountId]);
}

/** The picture still under discussion: the latest one since the last completed answer, as the web client used to resend. */
export async function currentImage(db: Pool, accountId: string, turns: Turn[]): Promise<Image | undefined> {
	const active = turns.slice(turns.findLastIndex(turn => turn.result.state !== "clarify") + 1);
	const id = active.findLast(turn => turn.imageId)?.imageId;
	const stored = id ? await readImage(db, accountId, id) : undefined;
	return stored && { contentType: stored.content_type, base64: stored.data.toString("base64") };
}

export async function withTransaction<T>(db: Pool, run: (client: PoolClient) => Promise<T>) {
	const client = await db.connect();
	try {
		await client.query("BEGIN");
		const result = await run(client);
		await client.query("COMMIT");
		return result;
	} catch (error) {
		await client.query("ROLLBACK");
		throw error;
	} finally {
		client.release();
	}
}

/**
 * Store the cards or the page made for one turn. They are made in the background, so the conversation may have gained
 * turns since; turns are only ever added, so the result still belongs to this one.
 */
export async function attachToTurn(db: Pool, accountId: string, conversationId: string, turn: number, made: Pick<Turn, "digest"> | Pick<Turn, "generatedPageId">) {
	return withTransaction(db, async client => {
		const { rows } = await client.query<{ revision: number }>(
			`UPDATE app_conversation
		SET turns=jsonb_set(turns, ARRAY[($4::int)::text], (turns->$4::int) || $1::jsonb),
		revision=revision+1, updated_at=now()
		WHERE id=$2 AND account_id=$3 AND jsonb_array_length(turns) > $4::int RETURNING revision`,
			[JSON.stringify(made), conversationId, accountId, turn]
		);
		// The UPDATE holds the same conversation lock as saving/removing an unfinished turn.
		if (rows.length && "generatedPageId" in made && made.generatedPageId) {
			await client.query(
				`WITH saved AS (
					DELETE FROM app_follow WHERE account_id=$1 AND policy_key=$2 RETURNING created_at
				)
				INSERT INTO app_follow(account_id,policy_key,created_at) SELECT $1,$3,created_at FROM saved
				ON CONFLICT(account_id,policy_key) DO UPDATE SET created_at=least(app_follow.created_at,excluded.created_at)`,
				[accountId, turnKey(conversationId, turn), made.generatedPageId]
			);
		}
		return rows[0]?.revision;
	});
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
	// Keep the original request and the first three answers even after free-text follow-ups.
	const active = turns.slice(turns.findLastIndex(turn => turn.result.state !== "clarify") + 1);
	const recent = active.length <= 4 ? turns.slice(-4) : active.length <= 8 ? active : [...active.slice(0, 4), ...active.slice(-4)];
	return recent.flatMap(({ text, standalone, result, digest }) => {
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
