/**
 * Answer-card canvases. The model lays a card out as a JSON tree of boxes, text, Phosphor icons and ECharts
 * charts styled with Tailwind classes. This module parses that JSON, reports every mistake in words the model
 * can act on, and renders the card to static HTML and CSS for a 400×400 canvas: icons are inlined from
 * @phosphor-icons/core and charts are drawn to SVG here, so the browser only shows the result (in a shadow root,
 * scaled to fit). Whether the rendered card fits its canvas is measured in a browser (card-check.ts).
 */
import { compile } from "@tailwindcss/node";
import * as echarts from "echarts";
import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const canvasSize = 400;
/** The smallest font size allowed on a card, in canvas pixels: cards are shown scaled down, often to about 75%. */
export const minFontPx = 20;
/** Every card uses these colors. Pictures get them through prompts/card-layout.md: accent marks what the card is about, muted the rest. */
export const colors = { paper: "#fafaf8", ink: "#1c1b1b", accent: "#a8413a", muted: "#d4d3d1", note: "#57534e", second: "#6f829b" };
/** Visible characters a picture may hold: only short labels, since the words are beside it. */
export const pictureChars = 16;

const fontStack = '"Noto Sans TC", "Noto Sans CJK TC", "PingFang TC", "Microsoft JhengHei", sans-serif';
const weights = ["regular", "bold", "fill", "duotone", "light", "thin"] as const;
const chartTypes = ["bar", "line", "pie", "scatter", "gauge", "funnel", "radar"] as const;
const chartKeys = new Set(["color", "textStyle", "grid", "xAxis", "yAxis", "series", "legend", "title", "radar", "polar", "angleAxis", "radiusAxis", "dataset"]);
const limits = { depth: 8, nodes: 60, classChars: 400, layoutChars: 9000 };

type Node =
	| { type: "box"; class?: string; children: Node[] }
	| { type: "text"; class?: string; text: string }
	| { type: "icon"; class?: string; name: string; weight?: (typeof weights)[number] }
	| { type: "chart"; class?: string; width: number; height: number; option: Record<string, unknown> };

const className = z.string().max(limits.classChars).optional();
const nodeSchema: z.ZodType<Node> = z.lazy(() =>
	z.discriminatedUnion("type", [
		z.object({ type: z.literal("box"), class: className, children: z.array(nodeSchema).max(12) }).strict(),
		z.object({ type: z.literal("text"), class: className, text: z.string().min(1).max(40) }).strict(),
		z.object({ type: z.literal("icon"), class: className, name: z.string().min(1).max(60), weight: z.enum(weights).optional() }).strict(),
		z
			.object({
				type: z.literal("chart"),
				class: className,
				width: z.number().int().min(40).max(canvasSize),
				height: z.number().int().min(40).max(canvasSize),
				option: z.record(z.string(), z.unknown())
			})
			.strict()
	])
) as z.ZodType<Node>;

export type Canvas = { html: string; css: string };
export type Built = { ok: true; canvas: Canvas; chars: number } | { ok: false; problems: string[] };

const require = createRequire(import.meta.url);
/** Phosphor's SVG folders, found through an exported file (the package does not export package.json). */
const iconRoot = dirname(dirname(require.resolve("@phosphor-icons/core/assets/regular/acorn.svg")));
const iconFiles = new Map(weights.map(weight => [weight, new Set(readdirSync(join(iconRoot, weight)))]));
const iconFile = (name: string, weight: (typeof weights)[number]) => (weight === "regular" ? `${name}.svg` : `${name}-${weight}.svg`);

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

/** CSS.escape, which Node does not have: how Tailwind writes a class name in a selector. */
function cssEscape(value: string) {
	let out = "";
	for (let index = 0; index < value.length; index++) {
		const char = value[index]!;
		const code = char.charCodeAt(0);
		if ((code >= 0x30 && code <= 0x39 && (index === 0 || (index === 1 && value[0] === "-"))) || code === 0x7f || code < 0x20) out += `\\${code.toString(16)} `;
		else if (code >= 0x80 || char === "-" || char === "_" || /[0-9A-Za-z]/.test(char)) out += char;
		else out += "\\" + char;
	}
	return out;
}

let compiler: ReturnType<typeof compile> | undefined;
/** Tailwind's theme and utilities, without preflight: the canvas has its own small reset (canvasBase). */
function tailwind() {
	compiler ??= compile('@layer theme, base, components, utilities;\n@import "tailwindcss/theme.css" layer(theme);\n@import "tailwindcss/utilities.css" layer(utilities);', {
		base: dirname(fileURLToPath(import.meta.url)),
		onDependency() {}
	});
	return compiler;
}

const canvasBase = `@layer base {
.card { width: ${canvasSize}px; height: ${canvasSize}px; overflow: hidden; position: relative; font-family: ${fontStack}; font-size: ${minFontPx}px; line-height: 1.4; text-wrap: pretty; color: #1c1b1b; background: #fff; -webkit-font-smoothing: antialiased; }
.card *, .card *::before, .card *::after { box-sizing: border-box; margin: 0; padding: 0; border: 0 solid; }
.card > div { width: 100%; height: 100%; }
.card svg { display: block; flex-shrink: 0; }
}`;

/** Which classes Tailwind knows. A known class gets a rule whose selector starts with its escaped name. */
async function classCss(classes: string[]) {
	const css = (await tailwind()).build(classes);
	const unknown = classes.filter(name => !new RegExp(`\\.${cssEscape(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`).test(css));
	return { css, unknown };
}

function chartProblems(option: Record<string, unknown>, where: string) {
	const problems: string[] = [];
	for (const key of Object.keys(option)) if (!chartKeys.has(key)) problems.push(`${where}：ECharts 選項 ${key} 不能用，只能用 ${[...chartKeys].join("、")}`);
	const series = Array.isArray(option.series) ? option.series : option.series ? [option.series] : [];
	if (!series.length) problems.push(`${where}：ECharts 選項需要 series`);
	for (const item of series) {
		const type = (item as { type?: unknown })?.type;
		if (!chartTypes.includes(type as (typeof chartTypes)[number])) problems.push(`${where}：沒有 ${String(type)} 這種圖表，series.type 只能是 ${chartTypes.join("、")}`);
	}
	const text = JSON.stringify(option);
	if (/image:\/\/|url\(|https?:\/\//i.test(text)) problems.push(`${where}：圖表不能載入圖片或網址`);
	return problems;
}

function drawChart(node: Extract<Node, { type: "chart" }>) {
	const chart = echarts.init(null, null, { renderer: "svg", ssr: true, width: node.width, height: node.height });
	try {
		chart.setOption({ textStyle: { fontFamily: fontStack, fontSize: minFontPx }, ...node.option, animation: false, tooltip: undefined, toolbox: undefined });
		return chart.renderToSVGString();
	} finally {
		chart.dispose();
	}
}

/**
 * Parse and render one card's layout (a JSON string). Problems are written for the model: what is wrong,
 * where (a node path such as 0.1.2 counts children from the root box), and what is allowed instead.
 */
export async function buildCanvas(layout: string, options: { maxChars?: number } = {}): Promise<Built> {
	const maxChars = options.maxChars ?? Infinity;
	if (layout.length > limits.layoutChars) return { ok: false, problems: [`版面 JSON 太長（${layout.length} 字元，上限 ${limits.layoutChars}）`] };
	let json: unknown;
	try {
		json = JSON.parse(layout);
	} catch (error) {
		return { ok: false, problems: [`版面不是正確的 JSON：${error instanceof Error ? error.message : String(error)}`] };
	}
	const parsed = nodeSchema.safeParse(json);
	if (!parsed.success) return { ok: false, problems: parsed.error.issues.slice(0, 8).map(issue => `版面格式錯誤（${issue.path.join(".") || "根節點"}）：${issue.message}`) };
	const root = parsed.data;
	if (root.type !== "box") return { ok: false, problems: ["根節點必須是 box"] };

	const problems: string[] = [];
	const classes = new Set<string>();
	let nodes = 0;
	let chars = 0;
	const visit = (node: Node, path: string, depth: number) => {
		nodes++;
		if (depth > limits.depth) problems.push(`節點 ${path}：巢狀太深（最多 ${limits.depth} 層）`);
		for (const name of (node.class ?? "").split(/\s+/).filter(Boolean)) {
			if (/url\(|\bimage-|^bg-\[(?!#|rgb|hsl|oklch|color)/i.test(name)) problems.push(`節點 ${path}：class「${name}」不能用，卡片不使用圖片`);
			else classes.add(name);
		}
		if (node.type === "text") chars += [...node.text].length;
		if (node.type === "icon") {
			const weight = node.weight ?? "regular";
			if (!iconFiles.get(weight)!.has(iconFile(node.name, weight)))
				problems.push(`節點 ${path}：Phosphor 沒有「${node.name}」這個 icon。名稱用 kebab-case，例如 piggy-bank、hand-coins、calendar-check、first-aid-kit`);
		}
		if (node.type === "chart") problems.push(...chartProblems(node.option, `節點 ${path}`));
		if (node.type === "box") node.children.forEach((child, index) => visit(child, `${path}.${index}`, depth + 1));
	};
	visit(root, "0", 1);
	if (nodes > limits.nodes) problems.push(`節點太多（${nodes} 個，上限 ${limits.nodes}）`);
	if (chars > maxChars) problems.push(`卡片上的文字太多（${chars} 字，上限 ${maxChars}）：刪掉次要的字`);
	const { css, unknown } = await classCss([...classes]);
	for (const name of unknown) problems.push(`Tailwind 沒有「${name}」這個 class`);
	if (problems.length) return { ok: false, problems };

	const render = async (node: Node, path: string): Promise<string> => {
		const attributes = (extra = "") => ` data-n="${path}"${node.class ? ` class="${escapeHtml(node.class)}"` : ""}${extra}`;
		switch (node.type) {
			case "box":
				return `<div${attributes()}>${(await Promise.all(node.children.map((child, index) => render(child, `${path}.${index}`)))).join("")}</div>`;
			case "text":
				return `<p${attributes()}>${escapeHtml(node.text)}</p>`;
			case "icon": {
				const svg = await readFile(join(iconRoot, node.weight ?? "regular", iconFile(node.name, node.weight ?? "regular")), "utf8");
				return svg.trim().replace(/^<svg /, `<svg${attributes(' aria-hidden="true"')} `);
			}
			case "chart":
				return `<div${attributes(` style="width:${node.width}px;height:${node.height}px"`)}>${drawChart(node)}</div>`;
		}
	};
	try {
		return { ok: true, canvas: { html: `<div class="card">${await render(root, "0")}</div>`, css: canvasBase + "\n" + css }, chars };
	} catch (error) {
		return { ok: false, problems: [`圖表畫不出來：${error instanceof Error ? error.message : String(error)}`] };
	}
}

/**
 * The words of a card, one short line each: what the card is about, its figure or result, what that means for the
 * reader, and (or an empty string) the condition behind it. digest.md writes them; they are shown as written.
 */
export type CardWords = { topic: string; figure: string; point: string; detail: string };

/**
 * A whole card: the words in fixed sizes and places, so a set reads as one, around the picture the model drew
 * (a JSON node) at node `pictureNode`. A picture that is not JSON is reported by buildCanvas.
 */
export const pictureNode = "0.2.0";
const figurePx = 48;
/** The figure's size: the same on every card, except that one too long for its row is made just small enough. */
function figureSize(text: string) {
	const ems = [...text].reduce((sum, char) => sum + (char.charCodeAt(0) < 0x80 ? 0.65 : 1), 0);
	return Math.min(figurePx, Math.floor((canvasSize - 48) / ems));
}
export function cardLayout(words: CardWords, picture: string) {
	const line = (text: string, className: string) => JSON.stringify({ type: "text", text, class: className });
	const children = [
		line(words.topic, `text-[24px] font-bold leading-tight text-[${colors.ink}]`),
		line(words.figure, `mt-1 text-[${figureSize(words.figure)}px] font-bold leading-tight whitespace-nowrap text-[${colors.accent}]`),
		`{"type":"box","class":"my-3 flex min-h-0 w-full flex-1 items-center justify-center overflow-hidden","children":[${picture}]}`,
		line(words.point, `text-[24px] font-bold leading-tight text-[${colors.ink}]`),
		...(words.detail ? [line(words.detail, `mt-1 text-[20px] leading-tight text-[${colors.note}]`)] : [])
	];
	return `{"type":"box","class":"flex flex-col p-6 bg-[${colors.paper}]","children":[${children.join(",")}]}`;
}

/** The picture of a card whose own picture still fails after it was drawn again. */
export const plainPicture = JSON.stringify({ type: "icon", name: "info", weight: "duotone", class: `size-28 text-[${colors.accent}]` });
