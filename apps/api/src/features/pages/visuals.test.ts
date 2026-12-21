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
