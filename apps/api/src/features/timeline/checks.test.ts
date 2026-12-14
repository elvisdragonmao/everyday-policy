import { describe, expect, test } from "vitest";
import { checkTimeline, type TimelineContext } from "./checks.js";
import { corroboratingDates, historyEntries } from "./history.js";
import type { TimelineOutput } from "./schema.js";

const section = (text: string) => ({ text, citedIds: ["law-1"] });

function card(change: { event?: Partial<TimelineOutput["event"]>; status?: TimelineOutput["policyStatus"]["status"] } = {}): TimelineOutput {
	return {
		status: "ok",
		rejectionReason: "",
		lifeDomain: "消費購物",
		secondaryTags: [],
		event: { name: "消費者保護法制定公布", type: "制定", historyEntry: 1, passed: "", promulgated: "1994-01-11", effective: "", dateNote: "公布日見沿革第 1 筆", ...change.event },
		home: {
			title: "網購能反悔，是哪一年開始的",
			summary: "1994 年 1 月 11 日，消費者保護法制定公布，消費者從此有了法律上的申訴與調解管道，買到問題商品不再只能自認倒楣。",
			illustration: "shopping-bag"
		},
		story: { eventTitle: "消費者保護法制定公布", before: section("本法制定前，沒有這部法律的申訴規定。"), change: section("制定公布全文 64 條。"), now: section("現行第 43 條規定申訴。") },
		policyStatus: { status: change.status ?? "現行", note: "全國法規資料庫現行", citedIds: ["law-1"] },
		relatedPolicies: []
	};
}

const context: TimelineContext = {
	history: historyEntries("1.中華民國八十三年一月十一日總統令制定公布全文64條\n2.中華民國九十二年一月二十二日總統令修正公布，自九十二年二月一日施行"),
	documentDates: { passed: [], promulgated: [], effective: [] },
	lawAbandoned: false,
	policies: new Set(),
	citable: new Set(["law-1"]),
	illustrations: new Set(["shopping-bag"]),
	recent: []
};

describe("checkTimeline", () => {
	test("a card whose dates come from the law's history passes", () => {
		expect(checkTimeline(card(), context).errors).toEqual([]);
	});

	test("a date the history does not state is an error, including an invented 三讀 date", () => {
		const { errors } = checkTimeline(card({ event: { passed: "1993-12-31", effective: "1994-01-13" } }), context);
		expect(errors).toEqual(["三讀通過日 1993-12-31 缺少本次事件的對應依據", "施行日 1994-01-13 缺少本次事件的對應依據"]);
	});

	test("an official document can corroborate dates for the same event", () => {
		const documents = ["消費者保護法於1994年1月7日立法院三讀通過，1994-01-11由總統令制定公布，自1994-01-13施行。"];
		const documentDates = corroboratingDates(documents, "消費者保護法", context.history[0]);
		expect(checkTimeline(card({ event: { passed: "1994-01-07", effective: "1994-01-13" } }), { ...context, documentDates }).errors).toEqual([]);
		expect(corroboratingDates(documents, "消費者保護法", context.history[1]).passed).toEqual([]);
		expect(corroboratingDates(documents, "其他法律", context.history[0]).effective).toEqual([]);
	});

	test("an abolished law is never 現行, and a missing history entry is an error", () => {
		expect(checkTimeline(card(), { ...context, lawAbandoned: true }).errors).toEqual(["法規已廢止，卻標示為現行"]);
		expect(checkTimeline(card({ event: { historyEntry: 9 } }), context).errors).toEqual(["沿革中沒有第 9 筆"]);
	});

	test("dates from another entry or another category cannot be reused", () => {
		const result = checkTimeline(card({ event: { passed: "1994-01-11", promulgated: "2003-01-22", effective: "2003-02-01" } }), context);
		expect(result.errors).toEqual(["三讀通過日 1994-01-11 缺少本次事件的對應依據", "公布日 2003-01-22 缺少本次事件的對應依據", "施行日 2003-02-01 缺少本次事件的對應依據"]);
	});
});
