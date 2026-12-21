import type { ApiModels } from "../../validation.js";
import { chartKinds } from "./schema.js";
export type ChartOptions = ApiModels["ChartOptions"];
type Kind = ChartOptions["preferred"][number];
const formats: Record<string, Kind> = {
	圓餅圖: "pie",
	餅圖: "pie",
	環狀圖: "pie",
	甜甜圈圖: "pie",
	長條圖: "bar",
	柱狀圖: "bar",
	條形圖: "bar",
	折線圖: "line",
	趨勢圖: "line",
	散佈圖: "scatter",
	散布圖: "scatter",
	散點圖: "scatter",
	儀表圖: "gauge",
	儀表板圖: "gauge",
	漏斗圖: "funnel",
	雷達圖: "radar",
	蜘蛛網圖: "radar"
};
const pattern = new RegExp(`${Object.keys(formats).join("|")}|\\b(?:pie|bar|line|scatter|gauge|funnel|radar)\\s*(?:chart|plot)\\b`, "gi");
const negative = /(?:不要|不用|不想|取消|無需|排除|避免|除了?)(?:再|用|看|畫|顯示|使用|呈現|幫我|任何|的|\s)*$/;
const variedPattern = /(?:各種|多種|不同|多元|多樣|各式)(?:不同|類型|形式|的|統計|\s)*圖表|不要每張都用同一種/;

// Process each turn in order. Exclusions persist until explicitly reversed.
export function chartOptions(words: string[]): ChartOptions | undefined {
	const preferred = new Set<Kind>();
	const excluded = new Set<Kind>();
	let varied = false;
	for (const text of words) {
		let hasPositive = false;
		for (const clause of text.normalize("NFKC").split(/[,。;!？?\n]|但(?:是)?|(?=改成|改用)/)) {
			if (/(?:不用|不要|取消)(?:任何|所有|全部|的|畫|用|再|統計|\s)*圖表/.test(clause)) {
				preferred.clear();
				excluded.clear();
				varied = false;
				if (!clause.includes("取消")) for (const kind of chartKinds) excluded.add(kind);
			}
			if (variedPattern.test(clause)) varied = true;
			const matches = [...clause.matchAll(pattern)];
			const excludeList = matches.length > 0 && (/^\s*(?:以外|之外|除外)/.test(clause.slice(matches.at(-1)!.index! + matches.at(-1)![0].length)) || negative.test(clause.slice(0, matches[0]!.index)));
			let replace = /^(?:改成|改用)/.test(clause) || (!hasPositive && !/(?:也要|加上|再加|另外|也想)/.test(clause));
			for (const match of matches) {
				const name = match[0].toLowerCase();
				const kind = formats[name] ?? chartKinds.find(k => name.startsWith(k))!;
				const before = clause.slice(0, match.index);
				const after = clause.slice(match.index! + match[0].length);
				if (negative.test(before) || /^\s*(?:以外|之外|除外|不要|不用)/.test(after) || (excludeList && !/(?:想要|只要|請用|換成|改畫|以外|之外)/.test(before))) {
					preferred.delete(kind);
					excluded.add(kind);
				} else {
					if (replace) preferred.clear();
					replace = false;
					hasPositive = true;
					excluded.delete(kind);
					preferred.add(kind);
				}
			}
		}
	}
	return preferred.size || excluded.size || varied ? { preferred: [...preferred], excluded: [...excluded], varied } : undefined;
}

export function chartPreference(words: string[]) {
	return chartOptions(words)?.preferred[0];
}
