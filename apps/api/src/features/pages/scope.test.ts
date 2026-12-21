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
		expect(decide(vague, { ...context, turns: rules.reviewAfterTurns }, rules)).toMatchObject({ decision: "clarify", canAsk: true, canSkip: false, report: { rule: "needs_topic" } });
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
		for (const turns of [0, 1, rules.reviewAfterTurns, 8]) {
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
		expect(await run()).toMatchObject({ state: "clarify", question: { prompt: budget.clarification.question } });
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

test("an established subject can be explored with no matching policies and no third narrowing question", async () => {
	const db = { query: async () => ({ rows: [] }) } as unknown as Pool;
	const turns = [
		["福瑞跟哪些政策有關？", "你說的福瑞是哪一種情況？"],
		["毛毛（獸裝）圈活動", "關於獸裝圈活動，你最想了解哪方面的規定？"],
		["整體的，都幫我看看，統計用長條圖以外的各種圖表", "獸裝圈活動中，你最想先看哪一類規範？"],
		["都可以都來點，想了解台灣政策對毛毛社群的友善程度", "你想先看哪一類規定？"],
		["就都來點", "你比較想先看哪一類規範？"],
		["都可以", ""]
	] as const;
	const run = (index: number, description: string = turns[index]![0], answers: string[] = []) =>
		analyzeScope(
			db,
			new Catalog(db, false),
			{
				input: "text",
				description,
				answers,
				context: analysisContext(turns.slice(0, index).map(([text, prompt]) => ({ text, result: { state: "clarify", policies: [], question: { prompt, choices: [] } } })))
			},
			new AbortController().signal
		);
	vi.spyOn(settings, "choiceFor").mockResolvedValue({ provider: "claude" });
	const raw = estimate({
		intent: "unspecified",
		title: "臺灣獸裝圈活動相關政策",
		normalizedIssue: "臺灣對毛毛社群及獸裝活動有哪些相關政策",
		aspect: "",
		intentConfidence: 0.65,
		clusters: [],
		dimensions: { ...budget.dimensions, breadth: 3, ambiguity: 2 },
		clarification: { question: "獸裝圈活動中，你最想先看哪一類規範？", options: ["公共空間", "活動場地"], expectedReduction: 0.5 }
	});
	const model = vi.spyOn(native, "runNative").mockResolvedValue(raw);
	try {
		for (const i of [2, 3, 4, 5]) {
			const result = await run(i);
			expect(result).toMatchObject({ state: "generate", plan: { intent: "overview", policyIds: [], chartOptions: { excluded: ["bar"], preferred: [], varied: true } }, scope: { rule: "overview" } });
			expect(result.plan?.chartPreference).toBeUndefined();
			expect(result.question).toBeUndefined();
			expect(questionPublicationKey(result.plan!)).not.toBe(questionPublicationKey({ ...result.plan!, chartOptions: undefined }));
		}
		expect(await run(0, "都可以")).toMatchObject({ state: "clarify" });
		expect(await run(0, "直接幫我整理")).toMatchObject({ state: "clarify" });
		expect(await run(2, "全部都想了解", ["__overview__"])).toMatchObject({ state: "generate", plan: { intent: "overview" } });
		expect(await run(2, "直接幫我整理", ["__generate__"])).toMatchObject({ state: "generate", scope: { rule: "user_skipped" } });
		model.mockResolvedValue({
			...raw,
			dimensions: { ...raw.dimensions, ambiguity: 4 },
			title: "待確認的政策議題",
			normalizedIssue: "",
			clarification: { question: "你說的福瑞是什麼？", options: ["獸裝活動", "其他意思"], expectedReduction: 0.7 }
		});
		expect(await run(1, "全部都想了解")).toMatchObject({ state: "clarify", question: { choices: [{ label: "獸裝活動" }, { label: "其他意思" }] } });
	} finally {
		vi.restoreAllMocks();
	}
});

test("a useful fourth clarification can offer both shortcuts, a repeat cannot restart the loop", async () => {
	const db = { query: async () => ({ rows: [] }) } as unknown as Pool;
	const run = () => analyzeScope(db, new Catalog(db, false), { input: "text", description: "經費", context: analysisContext(inquiry) }, new AbortController().signal);
	vi.spyOn(settings, "choiceFor").mockResolvedValue({ provider: "codex" });
	const wide = { ...budget, dimensions: { ...budget.dimensions, breadth: 4, ambiguity: 2 }, clarification: { ...budget.clarification, expectedReduction: 0.7 } };
	const model = vi.spyOn(native, "runNative").mockResolvedValue(wide);
	try {
		expect((await run()).question?.choices.map(choice => choice.label)).toEqual(["今年", "去年", "全部都想了解", "直接幫我整理"]);
		model.mockResolvedValue({ ...wide, clarification: { ...wide.clarification, repeated: true } });
		expect(await run()).toMatchObject({ state: "generate" });
		model.mockResolvedValue({ ...wide, clarification: { ...wide.clarification, expectedReduction: 0.2 } });
		expect(await run()).toMatchObject({ state: "generate" });
	} finally {
		vi.restoreAllMocks();
	}
});

test("a request for all aspects cannot resolve an ambiguous subject", () => {
	const exploratory = { ...context, turns: 3, anchored: true, overview: true };
	const broad = estimate({ intentConfidence: 0.3, intent: "unspecified", dimensions: { ...budget.dimensions, ambiguity: 3 } });
	expect(decide({ ...broad, clarification: { ...broad.clarification, focus: "subject" } }, exploratory, rules)).toMatchObject({ decision: "clarify", canAsk: true, canSkip: false });
	expect(decide({ ...broad, clarification: { ...broad.clarification, focus: "aspect" } }, exploratory, rules)).toMatchObject({ decision: "generate", intent: "overview" });
	expect(decide({ ...broad, clarification: { ...broad.clarification, focus: "aspect" } }, { ...exploratory, overview: false }, rules)).toMatchObject({
		decision: "clarify",
		canAsk: true,
		canSkip: true
	});
});
