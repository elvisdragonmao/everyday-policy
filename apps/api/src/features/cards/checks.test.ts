import { describe, expect, test } from "vitest";
import { checkCard, numbersIn, textLength, verifyFacts, type CardContext } from "./checks.js";
import { diversify } from "./pipeline.js";
import type { CardOutput, Screening } from "./schema.js";

const body = "某連鎖健身房上週突然停業，會員預繳的課程費用無法退還。\n\n業者積欠 3,600 萬元，約 2000 名會員受影響。";

function screening(facts: Screening["verifiedFacts"]): Screening {
	return {
		suitable: true,
		rejectionReason: "",
		event: "健身房停業",
		affected: "健身房會員",
		cause: "業者停業",
		losses: [],
		consequences: [],
		rightsIssues: [],
		verifiedFacts: facts,
		unverifiedClaims: [],
		lifeDomain: "消費購物",
		crisisType: "A",
		secondaryTags: [],
		coreProblem: "預付的課程費拿不回來",
		remedyNeeds: []
	};
}

function card(change: { front?: Partial<CardOutput["front"]>; back?: Partial<CardOutput["back"]> } = {}): CardOutput {
	return {
		status: "ok",
		rejectionReason: "",
		front: {
			title: "健身還沒瘦，錢包先瘦了",
			scenario: "你刷卡買了一整年的健身課，原本打算今年好好運動。某天來到健身房，卻發現大門深鎖、業者聯繫不上，跟你一樣受影響的會員約有2000名，預繳的課程費用一堂都還沒用到。",
			consequences: ["課程費用拿不回來"],
			adaptedDetails: ["刷卡付款"],
			illustration: "locked-shutter",
			...change.front
		},
		back: {
			itemName: "消費者的金錢護盾",
			title: "付出去的錢，不一定只能認賠",
			illustration: "shield",
			solutions: [
				{
					problem: "已經付的課程費怎麼辦？",
					policyId: "7",
					solutionType: "補救型",
					action: "向業者申訴，未獲處理再申請消費爭議調解。",
					eligibility: "與企業經營者發生消費爭議的消費者。",
					limitations: "需向主管機關確認。",
					authority: "直轄市或縣（市）消費爭議調解委員會",
					citedIds: ["law-1", "law-99"]
				}
			],
			cta: "查看消費爭議申訴與調解",
			relatedPolicyIds: ["8", "404"],
			...change.back
		}
	};
}

const context: CardContext = {
	body,
	policies: new Set(["7", "8"]),
	citable: new Set(["law-1"]),
	frontIllustrations: new Set(["locked-shutter"]),
	backIllustrations: new Set(["shield"]),
	recent: []
};

describe("verifyFacts", () => {
	test("keeps facts quoted from the story, across line breaks, and drops the rest", () => {
		const result = verifyFacts(
			screening([
				{ fact: "健身房停業", quote: "某連鎖健身房上週突然停業" },
				{ fact: "跨段落", quote: "費用無法退還。業者積欠" },
				{ fact: "改寫過的引句", quote: "健身房倒閉了" },
				{ fact: "太短", quote: "會員" }
			]),
			body
		);
		expect(result.kept.map(item => item.fact)).toEqual(["健身房停業", "跨段落"]);
		expect(result.dropped).toEqual(["改寫過的引句", "太短"]);
	});
});

describe("checkCard", () => {
	test("a card that follows the rules has no errors; unknown sources and related policies are removed", () => {
		const result = checkCard(card(), context);
		expect(result.errors).toEqual([]);
		expect(result.output.back.solutions[0]!.citedIds).toEqual(["law-1"]);
		expect(result.output.back.relatedPolicyIds).toEqual(["8"]);
		expect(result.warnings).toContain("解方 1 移除了無法引用的來源 law-99");
	});

	test("a number the story does not state is an error, even when its digits appear inside another number", () => {
		const result = checkCard(card({ front: { scenario: "你預繳了 600 元的課程，健身房卻停業了，業者積欠 3600 萬元。" } }), context);
		expect(result.errors).toEqual(["故事裡的數字 600 不在新聞原文中"]);
	});

	test("unknown policies, uncited solutions, unknown pictures and a vague button are errors", () => {
		const solution = { ...card().back.solutions[0]!, policyId: "999", citedIds: ["12345"] };
		const result = checkCard(card({ front: { illustration: "rocket" }, back: { solutions: [solution], cta: "了解更多" } }), context);
		expect(result.errors).toEqual(["正面插圖 rocket 不在插圖清單中", "按鈕文案「了解更多」沒有說明能看到什麼", "解方 1 的政策 ID 999 不存在", "解方 1 沒有可引用的官方依據"]);
	});

	test("length and repetition are warnings for the reviewer, not errors", () => {
		const result = checkCard(card({ front: { title: "倒閉" } }), { ...context, recent: [{ title: "倒閉", frontIllustration: "locked-shutter", backIllustration: "shield" }] });
		expect(result.errors).toEqual([]);
		expect(result.warnings).toEqual(expect.arrayContaining(["標題 2 字，原則是 8–18 字", "標題和近期的卡片重複", "正反面插圖組合和近期的卡片重複"]));
	});
});

test("textLength counts characters without whitespace", () => {
	expect(textLength("健身 還沒瘦\n")).toBe(5);
	expect(numbersIn("約 2,000 名、30 日")).toEqual(["2000", "30"]);
});

test("diversify takes the least-used category first and counts its own picks", () => {
	const recent = [
		{ lifeDomain: "消費購物", crisisType: "A" },
		{ lifeDomain: "消費購物", crisisType: "A" },
		{ lifeDomain: "職場勞動", crisisType: "C" }
	];
	const candidates = [
		{ id: 1, lifeDomain: "消費購物", crisisType: "A" },
		{ id: 2, lifeDomain: "職場勞動", crisisType: "C" },
		{ id: 3, lifeDomain: "居住租屋", crisisType: "D" },
		{ id: 4, lifeDomain: "居住租屋", crisisType: "D" }
	];
	expect(diversify(candidates, recent).map(item => item.id)).toEqual([3, 2, 4, 1]);
});
