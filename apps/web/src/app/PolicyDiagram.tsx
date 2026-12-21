import {
	BarChart,
	FunnelChart,
	GaugeChart,
	LineChart,
	PieChart,
	RadarChart,
	ScatterChart,
	type BarSeriesOption,
	type FunnelSeriesOption,
	type GaugeSeriesOption,
	type LineSeriesOption,
	type PieSeriesOption,
	type RadarSeriesOption,
	type ScatterSeriesOption
} from "echarts/charts";
import { GridComponent, TooltipComponent, type GridComponentOption, type TooltipComponentOption } from "echarts/components";
import { init, use, type ComposeOption } from "echarts/core";
import { SVGRenderer } from "echarts/renderers";
import { useEffect, useRef } from "react";
import type { Models } from "./api";

use([GaugeChart, FunnelChart, RadarChart, ScatterChart, BarChart, LineChart, PieChart, GridComponent, TooltipComponent, SVGRenderer]);

type DiagramOption = ComposeOption<
	GaugeSeriesOption | FunnelSeriesOption | RadarSeriesOption | ScatterSeriesOption | BarSeriesOption | LineSeriesOption | PieSeriesOption | GridComponentOption | TooltipComponentOption
>;
const number = new Intl.NumberFormat("zh-TW", { maximumFractionDigits: 2 });

function options(data: Models["Chart"], colors: string[], { ink, rule, text, paper }: { ink: string; rule: string; text: string; paper: string }): DiagramOption {
	const labels = data.points.map(point => point.label);
	const values = data.points.map(point => point.value);
	const common: DiagramOption = {
		animation: false,
		color: colors,
		textStyle: { fontFamily: "inherit", color: text, fontSize: 11 },
		tooltip: {
			trigger: "item",
			renderMode: "richText",
			confine: true,
			borderColor: rule,
			textStyle: { color: ink, fontSize: 12 },
			formatter: input => {
				const item = Array.isArray(input) ? input[0] : input;
				const point = item ? data.points[item.dataIndex] : undefined;
				if (data.kind === "radar") return data.points.map(p => p.label + " " + number.format(p.value) + "%").join("\n");
				if (point && data.kind === "scatter")
					return point.label + "\n" + data.xAxisLabel + " " + number.format(point.xValue!) + "\n" + data.title + " " + number.format(point.value) + (data.unit ?? "");
				return point ? `${point.label}  ${point.displayValue ?? number.format(point.value)}${point.displayShare ? `（${point.displayShare}）` : ""}` : "";
			}
		}
	};
	if (data.kind === "scatter")
		return {
			...common,
			grid: { left: 52, right: 24, top: 16, bottom: 54 },
			xAxis: { type: "value", name: data.xAxisLabel, nameLocation: "middle", nameGap: 30, scale: true, axisLabel: { hideOverlap: true } },
			yAxis: { type: "value", scale: true },
			series: [{ type: "scatter", symbolSize: 11, data: data.points.map(p => [p.xValue!, p.value]) }]
		};
	if (data.kind === "gauge")
		return {
			...common,
			series: [
				{
					type: "gauge",
					min: 0,
					max: 100,
					radius: "90%",
					progress: { show: true, width: 12 },
					axisLine: { lineStyle: { width: 12, color: [[1, rule]] } },
					axisTick: { show: false },
					splitLine: { show: false },
					axisLabel: { show: false },
					pointer: { width: 4, length: "58%" },
					detail: { formatter: "{value}%", fontSize: 22, color: ink, offsetCenter: [0, "60%"] },
					data: values
				}
			]
		};
	if (data.kind === "funnel")
		return {
			...common,
			series: [
				{
					type: "funnel",
					sort: "none",
					left: "3%",
					width: "55%",
					top: 8,
					bottom: 8,
					min: 0,
					max: values[0],
					gap: 3,
					label: { position: "right", color: ink, width: 84, overflow: "truncate" },
					labelLine: { length: 6 },
					data: data.points.map(p => ({ name: p.label, value: p.value }))
				}
			]
		};
	if (data.kind === "radar")
		return {
			...common,
			radar: { radius: "67%", axisName: { color: ink, width: 64, overflow: "truncate" }, nameGap: 6, indicator: labels.map(name => ({ name, min: 0, max: 100 })) },
			series: [{ type: "radar", areaStyle: { opacity: 0.18 }, data: [{ value: values }] }]
		};
	if (data.kind === "pie" || data.kind === "distribution") {
		const useShare = data.points.every(point => point.share !== undefined);
		return {
			...common,
			series: [
				{
					type: "pie",
					radius: ["49%", "83%"],
					itemStyle: { borderColor: paper, borderWidth: 2 },
					label: { show: false },
					data: data.points.map((point, index) => ({ name: point.label, value: Math.max(0, useShare ? (point.share ?? 0) : point.value), itemStyle: { color: colors[index % colors.length] } }))
				}
			]
		};
	}

	const category = { type: "category" as const, data: labels, axisTick: { show: false }, axisLine: { lineStyle: { color: rule } }, axisLabel: { color: text, hideOverlap: true } };
	const value = {
		type: "value" as const,
		splitNumber: 4,
		splitLine: { lineStyle: { color: rule } },
		axisLabel: { color: text, formatter: (point: number) => number.format(point) + (data.unit === "%" ? "%" : "") }
	};
	if (data.kind === "line") {
		return {
			...common,
			grid: { left: 45, right: 20, top: 22, bottom: 30 },
			xAxis: { ...category, boundaryGap: false },
			yAxis: { ...value, scale: true },
			series: [{ type: "line", data: values, symbol: "circle", symbolSize: 7, lineStyle: { width: 3 }, areaStyle: { opacity: 0.1 } }]
		};
	}

	return {
		...common,
		grid: { left: 86, right: 66, top: 12, bottom: 30 },
		xAxis: value,
		yAxis: { ...category, inverse: true, axisLabel: { ...category.axisLabel, width: 75, overflow: "truncate" } },
		series: [
			{
				type: "bar",
				data: values,
				barMaxWidth: 26,
				itemStyle: { borderRadius: 3 },
				label: {
					show: true,
					position: "right",
					color: ink,
					formatter: ({ dataIndex }) => data.points[dataIndex]?.displayValue ?? number.format(values[dataIndex] ?? 0)
				}
			}
		]
	};
}

export default function PolicyDiagram({ data, colors }: { data: Models["Chart"]; colors: string[] }) {
	const plot = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const node = plot.current;
		if (!node) return;
		const chart = init(node, undefined, { renderer: "svg" });
		const style = getComputedStyle(node);
		const get = (token: string) => style.getPropertyValue(token).trim();
		chart.setOption(
			options(
				data,
				colors.map(color => get(color.slice(4, -1))),
				{ ink: get("--ink"), rule: get("--line"), text: get("--muted"), paper: get("--white") }
			)
		);
		const resize = new ResizeObserver(() => chart.resize());
		resize.observe(node);
		return () => {
			resize.disconnect();
			chart.dispose();
		};
	}, [data, colors]);
	return <div className={data.kind === "pie" || data.kind === "distribution" ? "chart-plot chart-plot-pie" : "chart-plot"} ref={plot} aria-hidden="true" />;
}
