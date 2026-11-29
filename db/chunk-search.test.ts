import { Pool } from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";

// Task 1 "done when": a chunk inserted into the schema is found by a Chinese keyword through the
// ParadeDB BM25 index with the Jieba tokenizer. Requires the compose `db` (ParadeDB) running and
// `pnpm db:migrate` already applied. Connection matches the app's env convention and the
// .env.example local defaults, so `pnpm test` works against a local dev database.
const pool = new Pool({
	host: process.env.PGHOST ?? "127.0.0.1",
	port: Number(process.env.PGPORT ?? 5432),
	database: "everyday_policy",
	user: "everyday_policy",
	password: process.env.POSTGRES_PASSWORD ?? "everyday_policy_local"
});

const sampleText = "新竹先導公車試辦計畫擴大服務路線";
let insertedId: string;

beforeAll(async () => {
	const { rows } = await pool.query<{ id: string }>("INSERT INTO chunk (owner_type, owner_id, seq, text) VALUES ('test', 1, 0, $1) RETURNING id", [sampleText]);
	insertedId = rows[0].id;
});

afterAll(async () => {
	if (insertedId) {
		await pool.query("DELETE FROM chunk WHERE id = $1", [insertedId]);
	}
	await pool.end();
});

test("BM25 finds a chunk by a Chinese keyword", async () => {
	// 公車 is a token Jieba splits out of the sample sentence; the BM25 index matches on it.
	const { rows } = await pool.query<{ id: string; text: string }>("SELECT id, text FROM chunk WHERE text @@@ $1", ["公車"]);
	expect(rows.map(row => row.id)).toContain(insertedId);
});
