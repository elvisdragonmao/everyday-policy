import { existsSync } from "node:fs";
import type { Pool } from "pg";
import { afterAll, expect, test } from "vitest";
import { closeCardBrowser } from "./card-check.js";
import { wordsFor } from "./conversations.js";
import { assembleDigest, drawCards, readDigestRules } from "./digest.js";
import { digestSchema } from "./schema.js";

/** A database holding one official source (1) and no laws. */
const db = {
	query: async (_: string, [ids]: [string[]]) => ({ rows: ids.includes("1") ? [{ id: "1", title: "官方文件", url: "https://example.gov.tw/a", publisher: "內政部", date: null }] : [] })
} as unknown as Pool;
/** A card as the model writes it, with its evidence notes. */
const card = (topic: string, ...sourceIds: string[]) => ({ evidence: "來源原文", topic, figure: "多67元", point: "每小時至少多給", detail: "", sourceIds });
const written = (cards: ReturnType<typeof card>[], note = "") => ({ general: "一般規定", cards, note });

test("cards without a valid official source are removed, and unknown citations are dropped", async () => {
	const { digest } = await assembleDigest(db, written([card("留下", "1", "99", "1"), card("移除", "99"), card("也移除", "law-5")]), { asOf: "2026-01-01", cards: 3 });
	expect(digest.cards).toEqual([{ title: "留下", text: "多67元，每小時至少多給。", sourceIds: ["1"] }]);
	expect(digest.documents.map(doc => doc.id)).toEqual(["1"]);
	expect(digest.note).toBeUndefined();
});

test("a digest with no card left always explains itself", async () => {
	const options = { asOf: "2026-01-01", cards: 3 };
	expect((await assembleDigest(db, written([], "查不到這項補助"), options)).digest.note).toBe("查不到這項補助");
	expect((await assembleDigest(db, written([card("移除", "99")]), options)).digest.note).toBeTruthy();
});

test("the number of cards follows the setting", async () => {
	const { cards } = await readDigestRules();
	const many = Array.from({ length: cards + 1 }, (_, index) => card("第" + index, "1"));
	expect(digestSchema(cards).safeParse(written(many)).success).toBe(false);
	expect((await assembleDigest(db, written(many), { asOf: "2026-01-01", cards })).digest.cards).toHaveLength(cards);
});

test("the notes are not shown, and the stored text holds every line of the card", async () => {
	const { digest, toDraw } = await assembleDigest(db, written([{ ...card("加班費怎麼算？", "1"), detail: "以時薪200元計算。" }]), { asOf: "2026-01-01", cards: 3 });
	expect(digest.cards).toEqual([{ title: "加班費怎麼算？", text: "多67元，每小時至少多給，以時薪200元計算。", sourceIds: ["1"] }]);
	expect(digest).not.toHaveProperty("general");
	expect(toDraw).toEqual([{ words: { topic: "加班費怎麼算？", figure: "多67元", point: "每小時至少多給", detail: "以時薪200元計算" }, evidence: "來源原文" }]);
});

/** Drawing measures in Chromium: CHROMIUM_PATH, or Google Chrome on a Mac. */
const browser = Boolean(process.env.CHROMIUM_PATH) || existsSync("/Applications/Google Chrome.app");
afterAll(() => closeCardBrowser());

test.skipIf(!browser)("each card is drawn again with its problems, then falls back to a plain icon", { timeout: 30000 }, async () => {
	const broken = { picture: "{oops", problems: [] };
	const seen: (string[] | undefined)[] = [];
	const [canvas] = await drawCards([{ words: { topic: "退休後健保費", figure: "自付六成", point: "其他由政府負擔", detail: "" }, evidence: "" }], async (_, previous) => {
		seen.push(previous?.problems);
		return broken;
	});
	expect(seen).toHaveLength(2);
	expect(seen[0]).toBeUndefined();
	expect(seen[1]!.join()).toMatch(/JSON/);
	expect(canvas!.html).toContain("退休後健保費");
});

test("cards see the user's own words back to the last completed answer", () => {
	const clarify = (text: string, prompt: string) => ({ text, result: { state: "clarify" as const, policies: [], question: { prompt, choices: [] } } });
	const done = (text: string) => ({ text, result: { state: "generate" as const, policies: [] } });
	const turns = [done("別的事"), clarify("塞車好煩", "你最困擾的是？"), done("上班時間"), done("之後的事")];
	expect(wordsFor(turns, 2)).toEqual([{ text: "塞車好煩" }, { text: "上班時間", asked: "你最困擾的是？" }]);
	expect(wordsFor(turns, 0)).toEqual([{ text: "別的事" }]);
});
