import { describe, expect, test } from "vitest";
import type { ScopeEstimate } from "./schema.js";
import { activeInquiry, decide, guideBereavement, pickPages, readScopeRules } from "./scope.js";
import { hasPolicyTopic, isGenerationCommand } from "./topic.js";

const rules = await readScopeRules();
const context = { turns: 0, forced: false, duplicate: false };

function estimate(change: Partial<ScopeEstimate> = {}): ScopeEstimate {
	return {
		reply: "",
		relevant: true,
		normalizedIssue: "租屋者想知道租金補貼的申請資格",
		title: "租金補貼：申請資格",
		aspect: "申請資格",
		intent: "specific",
		intentConfidence: 0.9,
		dimensions: { breadth: 1, ambiguity: 0, jurisdiction: 1, audience: 1, mechanism: 1, time: 0 },
		clusters: [{ name: "租金補貼", cost: 2, policyIds: [] }],
		duplicateOf: "",
		matchingPageIds: [],
		clarification: { question: "你屬於哪一類租屋者？", options: ["單身青年", "新婚", "育兒家庭"], expectedReduction: 0.5 },
		category: "居住交通",
		assumptions: [],
		...change
	};
}

test("only offered pages are returned, the exact one first and without repeats", () => {
	const offered = new Map(["page-1", "page-2", "7", "8"].map(id => [id, id]));
	expect(pickPages(offered, ["page-2", "page-99", "7", " page-2 ", "page-1", "8"])).toEqual(["page-2", "7", "page-1"]);
	expect(pickPages(offered, ["", "made-up"])).toEqual([]);
});

describe("decide (prompts/scope-rules.json)", () => {
	test("a clear question that fits one page is generated", () => {
		expect(decide(estimate(), context, rules)).toMatchObject({ decision: "generate", intent: "analysis", report: { rule: "clear_and_fits" } });
	});

	test("confidence alone is not enough when the model rates the question ambiguous", () => {
		const unclear = estimate({ dimensions: { breadth: 1, ambiguity: rules.maxAmbiguity + 1, jurisdiction: 1, audience: 1, mechanism: 1, time: 0 } });
		expect(decide(unclear, context, rules)).toMatchObject({ decision: "clarify", canSkip: false, report: { rule: "needs_topic" } });
	});

	test("a later question is judged the same way as the first", () => {
		const vague = estimate({ intentConfidence: 0.5 });
		for (const turns of [0, 1, 2]) expect(decide(vague, { ...context, turns }, rules).decision).toBe("clarify");
		expect(decide(vague, { ...context, turns: rules.maxClarifyingTurns }, rules)).toMatchObject({ decision: "clarify", canAsk: false, canSkip: false, report: { rule: "needs_topic" } });
	});

	test("a bare bereavement disclosure receives concrete options even if the model missed the policy connection", () => {
		const guided = guideBereavement(estimate({ relevant: false }), "我媽死了");
		expect(decide(guided, { ...context, duplicate: true }, rules).decision).toBe("clarify");
		expect(guided.clarification.options).toContain("喪葬給付或補助");
		const second = guideBereavement(estimate(), "身後手續與文件", [
			{ role: "user", text: "我媽死了" },
			{ role: "assistant", text: guided.clarification.question, state: "clarify" }
		]);
		expect(decide(second, { ...context, turns: 1 }, rules).decision).toBe("clarify");
		expect(second.clarification.options).toContain("死亡登記");
		expect(guideBereavement(estimate(), "我媽過世了，勞保喪葬津貼怎麼申請？").intent).toBe("specific");
	});

	test("a new inquiry has its own clarification budget", () => {
		const earlier = { role: "assistant", text: "你想了解什麼？", state: "clarify" } as const;
		const completed = { role: "assistant", text: "為你整理分析", state: "generate" } as const;
		const current = { role: "user", text: "我想問另一件事" } as const;
		expect(activeInquiry([earlier, completed, current, earlier])).toEqual([current, earlier]);
		const ambiguous = estimate({ intent: "unspecified", clarification: { question: "你想先處理哪一道手續？", options: ["死亡登記", "後續文件"], expectedReduction: 0.2 } });
		expect(decide(ambiguous, { ...context, turns: 1, duplicate: true }, rules).decision).toBe("clarify");
	});

	test("a question that narrows too little can be skipped when the topic is clear", () => {
		const vague = estimate({
			dimensions: { breadth: 4, ambiguity: 2, jurisdiction: 4, audience: 4, mechanism: 4, time: 4 },
			clarification: { question: "你住哪裡？", options: ["北部", "南部"], expectedReduction: 0.2 }
		});
		expect(decide(vague, context, rules).report.rule).toBe("no_useful_question");
	});

	test("a score at or above broadScore is not generated directly", () => {
		const broad = estimate({ dimensions: { breadth: 4, ambiguity: rules.maxAmbiguity, jurisdiction: 4, audience: 4, mechanism: 4, time: 4 } });
		expect(broad.dimensions.ambiguity).toBeLessThanOrEqual(rules.maxAmbiguity);
		const { report } = decide(broad, context, rules);
		expect(report.score).toBeGreaterThanOrEqual(rules.broadScore);
		expect(report.rule).toBe("useful_question");
	});

	test("skipping clarification any number of times cannot publish a placeholder", () => {
		const pending = estimate({ title: "待確認的政策議題", normalizedIssue: "待釐清的政策問題" });
		for (const turns of [0, 1, rules.maxClarifyingTurns, 8]) {
			expect(decide(pending, { ...context, turns, forced: true, duplicate: true }, rules)).toMatchObject({ decision: "clarify", canSkip: false, report: { rule: "needs_topic" } });
		}
		expect(hasPolicyTopic("待確認的政策議題")).toBe(false);
		expect(hasPolicyTopic("租金補貼：申請資格")).toBe(true);
		expect(isGenerationCommand("直接幫我生成")).toBe(true);
		expect(isGenerationCommand("先直接幫我整理。")).toBe(true);
		expect(isGenerationCommand("幫我整理失業給付的申請條件")).toBe(false);
	});

	test("too many clusters for one page become an overview", () => {
		const wide = estimate({ clusters: [1, 2, 3, 4].map(n => ({ name: `群集${n}`, cost: 3, policyIds: [] })) });
		expect(decide(wide, { ...context, forced: true }, rules)).toMatchObject({ decision: "generate", intent: "overview", report: { rule: "user_skipped" } });
	});

	test("unrelated questions and duplicates come first", () => {
		expect(decide(estimate({ relevant: false }), context, rules).decision).toBe("no_match");
		expect(decide(estimate(), { ...context, duplicate: true, forced: true }, rules).decision).toBe("duplicate");
	});
});

import type { Pool } from "pg";
import { vi } from "vitest";
import * as native from "../ai/native.js";
import * as settings from "../ai/settings.js";
import { Catalog } from "../policies/catalog.js";
import { analysisContext } from "./conversations.js";
import { analyzeScope, chartPreference, confirmedFocus } from "./scope.js";
import { questionPublicationKey } from "./store.js";

const inquiry = ["哪些政策數據能畫圓餅圖？", "醫療健康", "心理健康"].map((text, i) => ({
	text,
	result: { state: "clarify" as const, policies: [], question: { prompt: ["哪個領域？", "哪個主題？", "想看哪類數據？"][i]!, choices: [] } }
}));
const budget = estimate({
	title: "心理健康政策預算",
	normalizedIssue: "心理健康的預算與經費分配",
	aspect: "預算與經費分配",
	intentConfidence: 0.7,
	dimensions: { breadth: 1, ambiguity: 1, jurisdiction: 2, audience: 1, mechanism: 1, time: 2 },
	clusters: [
		{ name: "心理健康韌性計畫與預算", cost: 2, policyIds: [] },
		{ name: "衛生經費", cost: 2, policyIds: [] }
	],
	category: "醫療健康",
	clarification: { question: "想了解哪個年度的經費？", options: ["今年", "去年"], expectedReduction: 0.5 }
});

test("confirmed answers suffice at 70% confidence, with the original chart preference", async () => {
	const db = { query: async () => ({ rows: [] }) } as unknown as Pool;
	const input = { description: budget.aspect, input: "text" as const, context: analysisContext(inquiry) };
	const run = () => analyzeScope(db, new Catalog(db, false), input, new AbortController().signal);
	vi.spyOn(settings, "choiceFor").mockResolvedValue({ provider: "claude" });
	const model = vi.spyOn(native, "runNative").mockResolvedValue(budget);
	try {
		const result = await run();
		expect(result).toMatchObject({ state: "generate", scope: { intentConfidence: 0.7, score: 31.3 }, plan: { chartPreference: "pie", aspect: budget.aspect } });
		expect(questionPublicationKey(result.plan!)).not.toBe(questionPublicationKey({ ...result.plan!, chartPreference: undefined }));
		model.mockResolvedValue({ ...budget, intent: "unspecified" });
		expect(await run()).toMatchObject({ state: "clarify", reply: budget.clarification.question });
		expect((await run()).question).toBeUndefined();
	} finally {
		vi.restoreAllMocks();
	}
});

test("a suggestion or a vague choice cannot establish a subject", () => {
	expect(confirmedFocus(budget, ["其他", budget.aspect])).toBe(false);
	expect(confirmedFocus(budget, ["心理健康", "其他"])).toBe(false);
	expect(chartPreference(["圓餅圖", "改用折線圖"])).toBe("line");
	expect(chartPreference(["圓餅圖", "不用圖表"])).toBeUndefined();
});

test("a long unfinished inquiry retains the original request and selections", () => {
	const history = analysisContext([...inquiry, ...Array(9).fill({ text: "補充", result: { state: "clarify", policies: [] } })]);
	expect(history.slice(0, 6)).toEqual(analysisContext(inquiry));
	expect(history.at(-2)?.text).toBe("補充");
});
