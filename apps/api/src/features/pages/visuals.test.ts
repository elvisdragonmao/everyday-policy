import { expect, test } from "vitest";
import { cardTools } from "../ai/providers.js";
import { validChartShape } from "./assemble.js";
import { iconFiles, searchIcons, weights } from "./card-icons.js";
import { cardToolDefinitions } from "./card-tools.js";
import { planCards } from "./digest.js";
import { chartKinds } from "./schema.js";
import { chartPreference } from "./scope.js";

test("the drawing MCP tools match the Codex and API allowlist and cover all installed icons", async () => {
	const tools = cardToolDefinitions(undefined);
	expect(tools.map(t => t.name).sort()).toEqual([...cardTools].sort());
	const browse = tools[0];
	const names = new Set<string>();
	const count = iconFiles.get("regular")!.size;
	for (let offset = 0; offset < count; offset += 25) {
		const page = await browse.run(undefined, { keyword: "", offset, limit: 999 });
		expect(page.total).toBe(count);
		expect(page.icons.length).toBeLessThanOrEqual(25);
		for (const icon of page.icons) {
			expect(icon.weights).toEqual(weights);
			names.add(icon.name);
		}
	}
	expect(names.size).toBe(count);
	expect(searchIcons("育兒津貼").icons[0]?.name).toBe("baby");
	expect(searchIcons("網路").icons[0]?.name).toBe("wifi-high");
	expect(searchIcons("PiggyBank").icons[0]?.name).toBe("piggy-bank");
	expect(searchIcons("not-a-real-icon").icons).toEqual([]);
});
test("parallel drawing gets distinct suggestions and a shared ordered plan", () => {
	const card = { words: { topic: "心理健康", figure: "諮詢", point: "心理支持", detail: "" }, evidence: "test", iconQuery: "brain" };
	const cards = planCards(
		[
			{ ...card, visual: "gauge" },
			{ ...card, visual: "steps" }
		],
		"gauge"
	);
	expect(cards[0]?.group).toEqual(cards[1]?.group);
	expect(cards[0]?.group?.map(c => c.visual)).toEqual(["gauge", "steps"]);
	expect(cards[0]?.iconCandidates?.[0]).toBe("brain");
	expect(cards[1]?.iconCandidates?.[0]).not.toBe("brain");
	expect(cards[1]?.index).toBe(2);
});
test("chart preference follows changes, negation and explicit cancellation", () => {
	expect(["長條圖", "折線圖", "環狀圖", "散佈圖", "儀表圖", "漏斗圖", "雷達圖"].map(name => chartPreference([name]))).toEqual(chartKinds);
	expect(chartPreference(["pie chart", "改用散布圖，不要圓餅圖"])).toBe("scatter");
	expect(chartPreference(["雷達圖", "不用圖表"])).toBeUndefined();
	expect(chartPreference(["scatter plot", "改成funnel chart"])).toBe("funnel");
});
test("reject misleading chart shapes before publication", () => {
	const chart = (kind: (typeof chartKinds)[number], values: number[]) => ({ title: "測試", unit: "%", kind, sourceIds: ["1"], points: values.map((value, i) => ({ value, label: String(i) })) });
	expect(validChartShape(chart("gauge", [101]))).toBe(false);
	expect(validChartShape(chart("gauge", [89]))).toBe(true);
	expect(validChartShape(chart("pie", [25, 25]))).toBe(false);
	expect(validChartShape(chart("radar", [60, 70]))).toBe(false);
	expect(validChartShape(chart("radar", [60, 70, 90]))).toBe(true);
	expect(validChartShape(chart("funnel", [50, 10, 30]))).toBe(false);
	expect(validChartShape(chart("funnel", [50, 30, 10]))).toBe(true);
	const scatter = chart("scatter", [5, 7]);
	expect(validChartShape(scatter)).toBe(false);
	expect(validChartShape({ ...scatter, xAxisLabel: "年齡", points: scatter.points.map((p, i) => ({ ...p, xValue: i + 25 })) })).toBe(true);
});

import { checkPicture } from "./card-tools.js";
import { chartOptions } from "./chart-options.js";

test("multiple formats, exclusions and reversals survive clarification", async () => {
	expect(chartOptions(["長條圖以外的各種圖表", "都可以"])).toEqual({ preferred: [], excluded: ["bar"], varied: true });
	expect(chartOptions(["不要長條圖和雷達圖，優先使用圓餅圖和折線圖"])).toEqual({ preferred: ["pie", "line"], excluded: ["bar", "radar"], varied: false });
	expect(chartOptions(["除了長條圖，其他都可以", "改用長條圖"])).toEqual({ preferred: ["bar"], excluded: [], varied: false });
	expect(chartOptions(["不同類型的圖表"])).toMatchObject({ varied: true });
	const words = { topic: "預算", figure: "支出", point: "比較", detail: "" };
	const options = chartOptions(["長條圖以外的各種圖表"])!;
	expect(planCards([{ words, evidence: "", visual: "bar" }], undefined, options)[0]?.visual).not.toBe("bar");
	const picture = JSON.stringify({ type: "chart", width: 300, height: 140, option: { series: [{ type: "bar", data: [2, 1] }] } });
	const result = await checkPicture(words, picture, options.excluded);
	expect(result.problems.join()).toContain("排除 bar");
});

import type { Pool } from "pg";
import { assemblePage } from "./assemble.js";
test("page assembly drops an excluded chart even when the source contains its numbers", async () => {
	const db = { query: async (sql: string) => ({ rows: sql.includes("FROM statistic") ? [{ number: "50" }] : [{ id: "1", title: "統計", url: "https://example.gov.tw" }] }) } as unknown as Pool;
	const chart = {
		title: "測試",
		sourceIds: ["1"],
		unit: "%",
		points: [
			{ label: "甲", value: 50 },
			{ label: "乙", value: 50 }
		]
	};
	const { page, removed } = await assemblePage(
		db,
		"123",
		{
			title: "政策預算",
			category: "醫療健康",
			summary: [{ text: "測試", sourceIds: ["1"] }],
			background: [],
			schemes: [],
			relatedPolicyIds: [],
			backgroundCharts: [
				{ ...chart, kind: "bar" },
				{ ...chart, kind: "pie", title: "占比" }
			]
		},
		{ asOf: "2026-01-01", state: "議題概覽", chartOptions: chartOptions(["除了長條圖以外的多種圖表"]) }
	);
	expect(page.backgroundCharts.map(chart => chart.kind)).toEqual(["pie"]);
	expect(removed.charts).toEqual(["測試"]);
});
