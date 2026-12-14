import { describe, expect, test } from "vitest";
import type { ScopeEstimate } from "./schema.js";
import { activeInquiry, decide, guideBereavement, readScopeRules } from "./scope.js";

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
		clarification: { question: "你屬於哪一類租屋者？", options: ["單身青年", "新婚", "育兒家庭"], expectedReduction: 0.5 },
		category: "居住交通",
		assumptions: [],
		...change
	};
}

describe("decide (prompts/scope-rules.json)", () => {
	test("a clear question that fits one page is generated", () => {
		expect(decide(estimate(), context, rules)).toMatchObject({ decision: "generate", intent: "analysis", report: { rule: "clear_and_fits" } });
	});

	test("confidence alone is not enough when the model rates the question ambiguous", () => {
		const unclear = estimate({ dimensions: { breadth: 1, ambiguity: rules.maxAmbiguity + 1, jurisdiction: 1, audience: 1, mechanism: 1, time: 0 } });
		expect(decide(unclear, context, rules).report.rule).toBe("useful_question");
	});

	test("a later question is judged the same way as the first", () => {
		const vague = estimate({ intentConfidence: 0.5 });
		for (const turns of [0, 1, 2]) expect(decide(vague, { ...context, turns }, rules).decision).toBe("clarify");
		expect(decide(vague, { ...context, turns: rules.maxClarifyingTurns }, rules).report.rule).toBe("turn_limit");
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

	test("a question that narrows too little is not asked", () => {
		const vague = estimate({ intentConfidence: 0.5, clarification: { question: "你住哪裡？", options: ["北部", "南部"], expectedReduction: 0.2 } });
		expect(decide(vague, context, rules).report.rule).toBe("no_useful_question");
	});

	test("a score at or above broadScore is not generated directly", () => {
		const broad = estimate({ dimensions: { breadth: 4, ambiguity: rules.maxAmbiguity, jurisdiction: 4, audience: 4, mechanism: 4, time: 4 } });
		expect(broad.dimensions.ambiguity).toBeLessThanOrEqual(rules.maxAmbiguity);
		const { report } = decide(broad, context, rules);
		expect(report.score).toBeGreaterThanOrEqual(rules.broadScore);
		expect(report.rule).toBe("useful_question");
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
