import { describe, expect, test } from "vitest";
import { checkQuestion, derivedStatus, lawsRepealed, similarity, type QuizContext } from "./checks.js";
import { spread } from "./pipeline.js";
import type { QuizOutput } from "./schema.js";

type Option = QuizOutput["options"][number];

function option(text: string, title: string, explanation: string, change: Partial<Option["feedback"]> = {}): Option {
	return {
		text,
		feedback: {
			title,
			policyExplanation: explanation,
			everydayRelevance: "下班後的訊息也和你的工時有關。",
			suggestedActionOrTradeoff: "留下訊息紀錄，必要時向勞工局申訴。",
			illustration: "phone-message",
			relatedPolicyIds: [],
			citedIds: ["law-1"],
			...change
		}
	};
}

function question(change: Partial<QuizOutput> = {}): QuizOutput {
	return {
		status: "ok",
		rejectionReason: "",
		lifeDomain: "職場勞動",
		secondaryDomains: [],
		questionType: "A",
		policyStatus: "現行",
		statusNote: "勞動基準法現行條文。",
		statusCitedIds: ["law-1"],
		scenario: "晚上 11 點，你已經準備睡覺，主管突然在通訊軟體傳來工作訊息。",
		question: "你會怎麼做？",
		options: [
			option("馬上回覆，怕影響工作", "怕不回訊息就被開除？雇主不能任意解僱你", "雇主終止勞動契約須符合法定事由，未回覆下班訊息不是當然的解僱理由。", {
				suggestedActionOrTradeoff: "被以此為由解僱時，可向地方勞工主管機關申請勞資爭議調解。",
				illustration: "id-badge"
			}),
			option("隔天上班再回", "下班後的休息時間，不是免費待命時間", "下班後若受雇主指揮監督而提供勞務，仍可能構成工作時間，受到工時與休息規範保障。"),
			option("先看事情緊不緊急", "就算只回一則訊息，也可能算工作時間", "工時認定看的是是否受雇主指揮監督提供勞務，而不是訊息長短或是否在辦公室。", {
				suggestedActionOrTradeoff: "下班後處理公事的時間記下來，作為加班費的依據。",
				illustration: "alarm-clock"
			})
		],
		hasCorrectAnswer: false,
		correctOptionId: "",
		...change
	};
}

const context: QuizContext = {
	policies: new Set(["7", "8"]),
	citable: new Set(["law-1", "42"]),
	illustrations: new Set(["phone-message", "alarm-clock", "id-badge"]),
	bannedTitles: ["原來，這也是政策議題！", "每個選項都有不同考量。", "你的選擇與政策息息相關。"],
	derivedStatus: null,
	lawsRepealed: false,
	recent: []
};

describe("checkQuestion", () => {
	test("a question that follows the rules has no errors or warnings", () => {
		const result = checkQuestion(question(), context);
		expect(result.errors).toEqual([]);
		expect(result.warnings).toEqual([]);
	});

	test("unknown sources and related policies are removed; a card left without a source is an error", () => {
		const options = question().options;
		options[0] = option("馬上回覆", "雇主不能任意解僱你", "雇主終止勞動契約須符合法定事由。", { citedIds: ["law-1", "999"], relatedPolicyIds: ["7", "404"] });
		options[1] = option("隔天再回", "休息時間不是待命時間", "受指揮監督提供勞務可能構成工作時間。", { citedIds: ["12345"] });
		const result = checkQuestion(question({ options }), context);
		expect(result.output.options[0]!.feedback.citedIds).toEqual(["law-1"]);
		expect(result.output.options[0]!.feedback.relatedPolicyIds).toEqual(["7"]);
		expect(result.warnings).toEqual(expect.arrayContaining(["選項 A 移除了無法引用的來源 999", "選項 A 移除了不存在的相關政策"]));
		expect(result.errors).toEqual(["選項 B 的回饋沒有可引用的官方依據"]);
	});

	test("option count, repeated options, repeated feedback, generic titles and restated choices are errors", () => {
		const [first] = question().options;
		expect(checkQuestion(question({ options: [first!] }), context).errors).toContain("有 1 個選項，必須是 2–4 個");

		const same = option("馬上回覆，怕影響工作", "不同標題也沒用", first!.feedback.policyExplanation);
		const generic = option("先看事情緊不緊急", "原來，這也是政策議題！", "完全不同的說明：工時看的是指揮監督。");
		const restated = option("隔天上班再回覆", "隔天上班再回覆！", "另一段說明：休息時間受法律保障，雇主不得任意要求待命。");
		const result = checkQuestion(question({ options: [first!, same, generic, restated] }), context);
		expect(result.errors).toEqual(
			expect.arrayContaining(["選項 C 的標題「原來，這也是政策議題！」是沒有資訊的通用標題", "選項 D 的標題只是重述選項，沒有揭露政策知識", "選項 A 和 B 的內容相同", "選項 A 和 B 的政策解釋幾乎相同"])
		);
	});

	test("only 權益認知型 may have a correct answer, and it must name an option", () => {
		const c = checkQuestion(question({ questionType: "C", hasCorrectAnswer: true, correctOptionId: "A" }), context);
		expect(c.errors).toEqual(["價值取捨型不得設定正確答案"]);
		const b = checkQuestion(question({ questionType: "B", hasCorrectAnswer: true, correctOptionId: "D" }), context);
		expect(b.errors).toEqual(["正確答案「D」不是任何一個選項"]);
		expect(checkQuestion(question({ questionType: "B", hasCorrectAnswer: true, correctOptionId: "B" }), context).errors).toEqual([]);
		expect(checkQuestion(question({ correctOptionId: "A" }), context).errors).toEqual(["沒有正確答案，correctOptionId 必須留空"]);
	});

	test("a proposal is never a right: 權益認知型 needs a binding policy, and the database's status wins", () => {
		expect(checkQuestion(question({ questionType: "B", policyStatus: "草案" }), context).errors).toEqual(["權益認知型只能用於現行或已通過的政策，這項政策是「草案」"]);
		expect(checkQuestion(question({ policyStatus: "提案" }), { ...context, derivedStatus: "現行" }).errors).toEqual(["政策狀態寫成「提案」，但資料庫顯示是「現行」"]);
		expect(checkQuestion(question({ questionType: "C", policyStatus: "討論中" }), context).errors).toEqual([]);
	});

	test("scenario length, an unsupported status and repeats of recent questions are warnings", () => {
		const base = question();
		const result = checkQuestion(question({ scenario: "主管傳訊息。", statusCitedIds: ["999"] }), {
			...context,
			recent: [{ scenario: "主管傳訊息。", titles: [base.options[1]!.feedback.title] }]
		});
		expect(result.errors).toEqual([]);
		expect(result.warnings).toEqual(["情境 6 字，原則是 20–60 字", "政策狀態沒有可引用的官方依據", "情境和近期的題目相似", "回饋標題和近期的題目重複"]);
	});

	test("an illustration outside the library is an error", () => {
		const options = question().options.map(item => ({ ...item, feedback: { ...item.feedback, illustration: "rocket" } }));
		const result = checkQuestion(question({ options }), context);
		expect(result.errors).toEqual(["選項 A 的插圖 rocket 不在插圖清單中", "選項 B 的插圖 rocket 不在插圖清單中", "選項 C 的插圖 rocket 不在插圖清單中"]);
		expect(result.warnings).toContain("選項 A 和 B 用了同一張插圖");
	});

	test("the same action under every option, a 日常困境型 on a draft and repealed laws are warnings", () => {
		const options = question().options.map(item => ({ ...item, feedback: { ...item.feedback, suggestedActionOrTradeoff: "向勞工局申訴。" } }));
		expect(checkQuestion(question({ options }), context).warnings).toContain("選項 B 和 C 的行動建議或取捨幾乎相同");
		const draft = checkQuestion(question({ policyStatus: "草案" }), context);
		expect(draft.errors).toEqual([]);
		expect(draft.warnings).toEqual(["日常困境型的行動建議要建立在現行規定上，這項政策是「草案」"]);
		expect(checkQuestion(question(), { ...context, lawsRepealed: true }).warnings).toEqual(["相關法規都已廢止，請確認政策是否仍是「現行」"]);
	});
});

test("derivedStatus trusts only what the database settles: a remedy on current articles", () => {
	expect(derivedStatus({ measureType: "救濟管道", laws: [{ abandoned: false }] })).toBe("現行");
	expect(derivedStatus({ measureType: null, laws: [{ abandoned: false }] })).toBeNull();
	expect(derivedStatus({ measureType: "救濟管道", laws: [] })).toBeNull();
	// A keyword link to a repealed law (言論自由日 → 懲治叛亂條例) does not make the policy repealed.
	expect(derivedStatus({ measureType: null, laws: [{ abandoned: true }] })).toBeNull();
	expect(lawsRepealed({ measureType: null, laws: [{ abandoned: true }, { abandoned: true }] })).toBe(true);
	expect(lawsRepealed({ measureType: null, laws: [{ abandoned: true }, { abandoned: false }] })).toBe(false);
	expect(lawsRepealed({ measureType: null, laws: [] })).toBe(false);
});

test("similarity ignores punctuation and whitespace", () => {
	expect(similarity("下班後，休息時間！", "下班後 休息時間")).toBe(1);
	expect(similarity("雇主不能任意解僱", "網購七日內可以退貨")).toBe(0);
});

test("spread picks the least-used domain and type group first, counting its own picks", () => {
	const recent = [
		{ lifeDomain: "消費購物", questionType: "A" },
		{ lifeDomain: "消費購物", questionType: "B" },
		{ lifeDomain: "職場勞動", questionType: "C" }
	];
	const items = [
		{ id: 1, domains: ["消費購物"], typeHint: "AB" as const },
		{ id: 2, domains: ["職場勞動"], typeHint: "CD" as const },
		{ id: 3, domains: ["居住租屋"], typeHint: "AB" as const },
		{ id: 4, domains: [], typeHint: "CD" as const },
		{ id: 5, domains: [], typeHint: "CD" as const }
	];
	expect(spread(items, recent).map(item => item.id)).toEqual([3, 4, 2, 5, 1]);
});
