import type { components } from "./generated/api.js";

type Page = components["schemas"]["PolicyPage"];
type Chart = components["schemas"]["Chart"];
export type SectionKind = "summary" | "background" | "chart" | "scheme";
export type PageSection = { anchor: string; label: string; excerpt: string; text: string; sourceIds: string[] };

/** Stored pages carry no section IDs, so a section is named by its kind and position. */
export function sectionAnchor(kind: SectionKind, index: number) {
	return `${kind}-${index + 1}`;
}

function chartText(chart: Chart) {
	const points = chart.points.map(point => `${point.label} ${point.displayValue ?? point.value}`).join("、");
	return [chart.title, chart.headline, chart.subtitle, points, chart.unit, chart.scope, chart.period].filter(Boolean).join("；");
}

/** Every part of a page an answer can point to. The API quotes from it and the page view links into it. */
export function pageSections(page: Page): PageSection[] {
	const section = (kind: SectionKind, index: number, label: string, text: string, sourceIds: string[]): PageSection => ({
		anchor: sectionAnchor(kind, index),
		label,
		excerpt: text.slice(0, 40),
		text,
		sourceIds
	});
	return [
		...page.summary.map((item, index) => section("summary", index, `重點摘要・第 ${index + 1} 點`, item.text, item.sourceIds)),
		...page.background.map((item, index) => section("background", index, `議題背景・第 ${index + 1} 段`, item.text, item.sourceIds)),
		...page.backgroundCharts.map((chart, index) => section("chart", index, `圖表・${chart.title}`, chartText(chart), chart.sourceIds)),
		...page.schemes.map((scheme, index) =>
			section(
				"scheme",
				index,
				`法規現狀・${scheme.title}`,
				[
					`${scheme.title}（${scheme.state}）`,
					scheme.description,
					scheme.milestone,
					...scheme.steps.map(step => [step.title, step.date, step.detail, step.action, step.current ? "（目前階段）" : ""].filter(Boolean).join(" "))
				]
					.filter(Boolean)
					.join("\n"),
				scheme.sourceIds
			)
		)
	];
}
