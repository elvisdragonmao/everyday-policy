import type { Pool } from "pg";
import { expect, test } from "vitest";
import { wordsFor } from "./conversations.js";
import { assembleDigest, readDigestRules } from "./digest.js";
import { cardLength, digestSchema } from "./schema.js";

/** A database holding one official source (1) and no laws. */
const db = {
	query: async (_: string, [ids]: [string[]]) => ({ rows: ids.includes("1") ? [{ id: "1", title: "官方文件", url: "https://example.gov.tw/a", publisher: "內政部", date: null }] : [] })
} as unknown as Pool;
const shown = (title: string, ...sourceIds: string[]) => ({ title, text: "每個月可以少付一些", sourceIds });
/** A card as the model writes it, with its evidence notes. */
const card = (title: string, ...sourceIds: string[]) => ({ evidence: "來源原文", ...shown(title, ...sourceIds) });
const written = (cards: ReturnType<typeof card>[], note = "") => ({ general: "一般規定", cards, note });

test("cards without a valid official source are removed, and unknown citations are dropped", async () => {
	const digest = await assembleDigest(db, written([card("留下", "1", "99", "1"), card("移除", "99"), card("也移除", "law-5")]), { asOf: "2026-01-01", cards: 3 });
	expect(digest.cards).toEqual([shown("留下", "1")]);
	expect(digest.documents.map(doc => doc.id)).toEqual(["1"]);
	expect(digest.note).toBeUndefined();
});

test("a digest with no card left always explains itself", async () => {
	const options = { asOf: "2026-01-01", cards: 3 };
	expect((await assembleDigest(db, written([], "查不到這項補助"), options)).note).toBe("查不到這項補助");
	expect((await assembleDigest(db, written([card("移除", "99")]), options)).note).toBeTruthy();
});

test("the number of cards follows the setting", async () => {
	const { cards } = await readDigestRules();
	const many = Array.from({ length: cards + 1 }, (_, index) => card("第" + index, "1"));
	expect(digestSchema(cards).safeParse(written(many)).success).toBe(false);
	expect((await assembleDigest(db, written(many), { asOf: "2026-01-01", cards })).cards).toHaveLength(cards);
});

test("a card a little over the asked length is still read, and the notes are not shown", async () => {
	const long = { ...card("稍長", "1"), text: "字".repeat(cardLength.asked.text + 5) };
	expect(digestSchema(3, cardLength.asked).safeParse(written([long])).success).toBe(false);
	const parsed = digestSchema(3).parse(written([long]));
	const digest = await assembleDigest(db, parsed, { asOf: "2026-01-01", cards: 3 });
	expect(digest.cards[0]).not.toHaveProperty("evidence");
	expect(digest).not.toHaveProperty("general");
});

test("cards see the user's own words back to the last completed answer", () => {
	const clarify = (text: string, prompt: string) => ({ text, result: { state: "clarify" as const, policies: [], question: { prompt, choices: [] } } });
	const done = (text: string) => ({ text, result: { state: "generate" as const, policies: [] } });
	const turns = [done("別的事"), clarify("塞車好煩", "你最困擾的是？"), done("上班時間"), done("之後的事")];
	expect(wordsFor(turns, 2)).toEqual([{ text: "塞車好煩" }, { text: "上班時間", asked: "你最困擾的是？" }]);
	expect(wordsFor(turns, 0)).toEqual([{ text: "別的事" }]);
});
