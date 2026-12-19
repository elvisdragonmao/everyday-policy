import { pageSections } from "@everyday-policy/contracts";
import { describe, expect, test } from "vitest";
import type { ApiModels } from "../../validation.js";
import { analysisContext } from "./conversations.js";
import { assembleAnswer, focusPage } from "./follow-up.js";

type Turn = ApiModels["ConversationTurn"];
const card = (id: string) => ({ id, title: id, tags: [] });
const turn = (pages: string[], extra: Partial<Turn> = {}): Turn => ({ text: "說了一件事", result: { state: "generate", policies: pages.map(card) }, ...extra });

const page: ApiModels["PolicyPage"] = {
	schemaVersion: 1,
	policy: card("page-7"),
	asOf: "2026-01-01",
	summary: [{ text: "摘要", sourceIds: ["1"] }],
	background: [
		{ text: "第一段", sourceIds: ["1"] },
		{ text: "第二段", sourceIds: ["2"] }
	],
	backgroundCharts: [],
	schemes: [{ title: "補貼方案", state: "實施中", description: "說明", steps: [{ title: "公布", date: "2025-01-01", current: true }], sourceIds: ["3"] }],
	viewpoints: [],
	viewpointCharts: [],
	documents: ["1", "2", "3"].map(id => ({ id, title: "文件" + id, url: "https://example.gov.tw/" + id, kind: "official" as const })),
	relatedPolicies: []
};

describe("which page a follow-up is about", () => {
	const turns = [turn(["page-1", "12"]), turn([], { generatedPageId: "page-7" }), turn([])];
	test("the page the user opened, when this conversation offered it", () => {
		expect(focusPage(turns, "12")).toBe("12");
		expect(focusPage(turns, "page-999")).toBe("page-7");
	});
	test("otherwise the latest one offered, or none", () => {
		expect(focusPage(turns)).toBe("page-7");
		expect(focusPage([turn([])])).toBeUndefined();
	});
});

describe("answers from a page", () => {
	test("sections are named by kind and position and include a scheme's steps", () => {
		expect(pageSections(page).map(section => section.anchor)).toEqual(["summary-1", "background-1", "background-2", "scheme-1"]);
		expect(pageSections(page).at(-1)!.text).toContain("2025-01-01");
	});
	test("unknown sections are dropped, with any paragraph left without one, and sources follow the sections", () => {
		const answer = assembleAnswer(page, {
			kind: "answer",
			message: "",
			paragraphs: [
				{ text: "有根據,很清楚", sections: ["background-2", "background-9", "background-2"] },
				{ text: "沒有根據", sections: ["made-up"] }
			]
		});
		expect(answer).toMatchObject({ pageId: "page-7", paragraphs: [{ text: "有根據，很清楚", sections: [{ anchor: "background-2", label: "議題背景・第 2 段", excerpt: "第二段" }] }] });
		expect(answer!.paragraphs).toHaveLength(1);
		expect(answer!.documents.map(doc => doc.id)).toEqual(["2"]);
	});
	test("an answer with nothing to point to is treated as a new issue", () => {
		expect(assembleAnswer(page, { kind: "answer", message: "", paragraphs: [{ text: "沒有根據", sections: [] }] })).toBeUndefined();
		expect(assembleAnswer(page, { kind: "new", message: "另一件事", paragraphs: [{ text: "x", sections: ["summary-1"] }] })).toBeUndefined();
	});
});

test("later turns see the rewritten message, the cards and the answers", () => {
	const digest = { cards: [{ title: "可以少付", text: "每月少一些", sourceIds: ["1"] }], documents: [], asOf: "2026-01-01" };
	const answer = { pageId: "page-7", pageTitle: "t", paragraphs: [{ text: "頁面的回答", sections: [] }], documents: [] };
	const context = analysisContext([turn([], { digest }), { text: "那我媽呢", standalone: "媽媽的健保費呢", result: { state: "answer", policies: [], answer } }]);
	expect(context[1]!.text).toContain("可以少付：每月少一些");
	expect(context.slice(2)).toEqual([
		{ role: "user", text: "媽媽的健保費呢" },
		{ role: "assistant", state: "answer", text: "頁面的回答" }
	]);
});
