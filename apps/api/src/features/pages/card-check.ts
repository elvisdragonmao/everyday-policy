/**
 * Measures rendered answer cards in headless Chromium: anything outside the 400×400 canvas, content clipped
 * inside a box, or text smaller than minFontPx is a problem the model must fix. The card is mounted in a shadow
 * root exactly as the web app shows it. One browser is started on first use and kept for the process.
 *
 * Chromium comes from CHROMIUM_PATH (the Docker image installs Debian's chromium) or, without it, from the
 * Google Chrome installed on this machine.
 */
import { chromium, type Browser, type Page } from "playwright-core";
import { canvasSize, minFontPx, type Canvas } from "./card-canvas.js";

let browser: Promise<Browser> | undefined;

function launch() {
	const executablePath = process.env.CHROMIUM_PATH;
	if (!browser) {
		const opening = chromium.launch(executablePath ? { executablePath, timeout: 10000 } : { channel: "chrome" });
		browser = opening;
		const reset = () => {
			if (browser === opening) browser = undefined;
		};
		void opening.then(instance => instance.once("disconnected", reset), reset);
	}
	return browser;
}

export async function closeCardBrowser() {
	const open = browser;
	browser = undefined;
	await (await open?.catch(() => undefined))?.close();
}

type Measured = {
	overflow: { n: string; text: string; side: string; px: number }[];
	clipped: { n: string; text: string; px: number }[];
	small: { n: string; text: string; px: number }[];
	wrapped: { n: string; text: string; rows: string[] }[];
	orphan: { n: string; text: string; rows: string[] }[];
	chart: { n: string; text: string; px: number }[];
};
/** Text this large is a card's headline number or result, and must stay on one line. */
const bigFontPx = 40;

/**
 * Runs in the page: mount the card in a shadow root, wait for fonts, and measure every node. Plain JavaScript
 * source, because tsx (used in development) adds helpers to compiled functions that do not exist in the page.
 */
const measureSource = `async ({ canvas, minFont, bigFont }) => {
	document.body.innerHTML = "";
	const host = document.createElement("div");
	document.body.append(host);
	const root = host.attachShadow({ mode: "open" });
	root.innerHTML = "<style>" + canvas.css + "</style>" + canvas.html;
	await document.fonts.ready;
	const card = root.querySelector(".card").getBoundingClientRect();
	const result = { overflow: [], clipped: [], small: [], wrapped: [], orphan: [], chart: [] };
	/** The text of each rendered line of a paragraph, from where each character lands. */
	const lines = element => {
		const found = [];
		const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			for (let index = 0; index < node.data.length; index++) {
				const range = document.createRange();
				range.setStart(node, index);
				range.setEnd(node, index + 1);
				const rect = range.getBoundingClientRect();
				if (!rect.width) continue;
				const last = found.at(-1);
				if (last && rect.top < last.bottom - rect.height / 2) last.text += node.data[index];
				else found.push({ text: node.data[index], bottom: rect.bottom });
			}
		}
		return found.map(line => line.text.trim()).filter(Boolean);
	};
	const label = element => (element.textContent || "").trim().slice(0, 16);
	for (const element of root.querySelectorAll("[data-n]")) {
		const n = element.getAttribute("data-n");
		const box = element.getBoundingClientRect();
		const sides = { 右邊: box.right - card.right, 下面: box.bottom - card.bottom, 左邊: card.left - box.left, 上面: card.top - box.top };
		for (const [side, px] of Object.entries(sides)) if (px > 0.5) result.overflow.push({ n, text: label(element), side, px: Math.ceil(px) });
		const svg = element.querySelector(":scope > svg");
		if (svg) {
			for (const label of svg.querySelectorAll("text")) {
				const rect = label.getBoundingClientRect();
				const out = Math.max(box.left - rect.left, rect.right - box.right, box.top - rect.top, rect.bottom - box.bottom);
				if (rect.width && out > 0.5) result.chart.push({ n, text: (label.textContent || "").trim().slice(0, 16), px: Math.ceil(out) });
			}
		}
		if (element instanceof HTMLElement) {
			const px = Math.max(element.scrollWidth - element.clientWidth, element.scrollHeight - element.clientHeight);
			if (px > 1 && getComputedStyle(element).overflow !== "visible") result.clipped.push({ n, text: label(element), px });
			if (element.tagName === "P") {
				const font = parseFloat(getComputedStyle(element).fontSize);
				if (font < minFont - 0.01) result.small.push({ n, text: label(element), px: font });
				const rows = lines(element);
				if (rows.length > 1 && font >= bigFont) result.wrapped.push({ n, text: label(element), rows });
				else if (rows.length > 1 && [...rows.at(-1).replace(/[，。、；：！？）」』]/g, "")].length <= 1) result.orphan.push({ n, text: label(element), rows });
			}
		}
	}
	return result;
}`;

function measure(page: Page, canvas: Canvas) {
	return page.evaluate(`(${measureSource})(${JSON.stringify({ canvas, minFont: minFontPx, bigFont: bigFontPx })})`) as Promise<Measured>;
}

/** Problems with each rendered card, in the order given; an empty list means the card fits. */
export async function checkCanvases(canvases: Canvas[]): Promise<string[][]> {
	if (!canvases.length) return [];
	const page = await (await launch()).newPage({ viewport: { width: canvasSize + 40, height: canvasSize + 40 } });
	try {
		await page.setContent("<!doctype html><html><body style='margin:0'></body></html>");
		const results: string[][] = [];
		for (const canvas of canvases) {
			const measured = await measure(page, canvas);
			results.push([
				...measured.overflow.map(item => `節點 ${item.n}${item.text ? `（「${item.text}」）` : ""}超出 ${canvasSize}×${canvasSize} 畫布${item.side} ${item.px}px`),
				...measured.clipped.map(item => `節點 ${item.n}${item.text ? `（「${item.text}」）` : ""}的內容放不下，被截掉 ${item.px}px`),
				...measured.small.map(item => `節點 ${item.n}（「${item.text}」）字級 ${item.px}px，最小要 ${minFontPx}px`),
				...measured.wrapped.map(item => `節點 ${item.n} 的大字斷成 ${item.rows.length} 行（${item.rows.map(row => `「${row}」`).join("、")}）：${bigFontPx}px 以上的字要在一行內，縮小字級或縮短文字`),
				...measured.chart.map(item => `節點 ${item.n} 的圖表文字「${item.text}」超出圖表範圍 ${item.px}px：調整 grid 留白、label 位置或圖表大小`),
				...measured.orphan.map(item => `節點 ${item.n} 斷行後最後一行只剩「${item.rows.at(-1)}」：縮短文字、調整寬度，或在意思完整的地方分成兩個 text`)
			]);
		}
		return results;
	} finally {
		await page.close();
	}
}

/** PNG screenshots of rendered cards, for reviewing cards by eye. */
export async function screenshotCanvases(canvases: Canvas[]): Promise<Buffer[]> {
	const page = await (await launch()).newPage({ viewport: { width: canvasSize, height: canvasSize } });
	try {
		await page.setContent("<!doctype html><html><body style='margin:0'></body></html>");
		const shots: Buffer[] = [];
		for (const canvas of canvases) {
			await measure(page, canvas);
			shots.push(await page.screenshot({ clip: { x: 0, y: 0, width: canvasSize, height: canvasSize } }));
		}
		return shots;
	} finally {
		await page.close();
	}
}
