import { expect, test } from "vitest";
import { chineseNumber, historyEntries, rocDates } from "./history.js";

test("Chinese numerals up to the hundreds", () => {
	expect(["八十三", "一百", "一百零四", "十二", "十", "二十二", "九十", "102"].map(chineseNumber)).toEqual([83, 100, 104, 12, 10, 22, 90, 102]);
	expect(chineseNumber("年")).toBeNull();
});

test("民國 dates become ISO dates, with or without 中華民國 and across line breaks", () => {
	expect(rocDates("中華民國八十三年一月十一日總統令；並自九十二年一\n月一日施行；一百零四年六月十七日")).toEqual(["1994-01-11", "2003-01-01", "2015-06-17"]);
	expect(rocDates("十三月一日")).toEqual([]);
});

test("a LawHistories text splits into numbered entries with their dates", () => {
	const history = `1.中華民國九十一年五月十五日總統（91）華總一義字第 09100095600
  號令制定公布全文 44 條
  中華民國九十一年八月二日行政院院臺勞字第 0910037330 號令發布定
  自九十二年一月一日施行
2.中華民國九十六年一月二十九日總統華總一義字第 09600009781  號令
  修正公布第 10 條條文`;
	expect(historyEntries(history)).toEqual([
		{
			no: 1,
			text: "中華民國九十一年五月十五日總統（91）華總一義字第09100095600號令制定公布全文44條中華民國九十一年八月二日行政院院臺勞字第0910037330號令發布定自九十二年一月一日施行",
			dates: ["2002-05-15", "2002-08-02", "2003-01-01"],
			eventDates: { passed: [], promulgated: ["2002-05-15"], effective: ["2003-01-01"] }
		},
		{ no: 2, text: "中華民國九十六年一月二十九日總統華總一義字第09600009781號令修正公布第10條條文", dates: ["2007-01-29"], eventDates: { passed: [], promulgated: ["2007-01-29"], effective: [] } }
	]);
});

test("same-day commencement is supported when the text explicitly says so", () => {
	const [entry] = historyEntries("1.中華民國八十三年一月十一日總統令制定公布全文64條；並自公布日施行");
	expect(entry?.eventDates).toEqual({ passed: [], promulgated: ["1994-01-11"], effective: ["1994-01-11"] });
});
