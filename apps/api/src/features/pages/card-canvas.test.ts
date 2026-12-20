import { existsSync } from "node:fs";
import { afterAll, expect, test } from "vitest";
import { buildCanvas, cardLayout, plainPicture } from "./card-canvas.js";
import { checkCanvases, closeCardBrowser } from "./card-check.js";
import { checkPicture } from "./card-tools.js";
import { cardLength } from "./schema.js";

const box = (children: object[], className = "flex flex-col gap-4 p-8") => JSON.stringify({ type: "box", class: className, children });
const text = (value: string, className = "text-[24px]") => ({ type: "text", text: value, class: className });

test("a valid layout becomes HTML with inlined icons, chart SVG and only the CSS it uses", async () => {
	const built = await buildCanvas(
		box([
			{ type: "icon", name: "piggy-bank", weight: "duotone", class: "size-12 text-emerald-700" },
			text("<每月少付>"),
			{ type: "chart", width: 300, height: 120, option: { xAxis: { type: "category", data: ["前", "後"] }, yAxis: {}, series: [{ type: "bar", data: [2, 1] }] } }
		])
	);
	if (!built.ok) throw new Error(built.problems.join("; "));
	expect(built.canvas.html).toContain("&lt;每月少付&gt;");
	expect(built.canvas.html).toMatch(/<svg data-n="0\.0"/);
	expect(built.canvas.html).toMatch(/<div data-n="0\.2" style="width:300px;height:120px"><svg/);
	expect(built.canvas.css).toContain("text-emerald-700");
	expect(built.canvas.css).not.toContain("text-red-500");
});

test("every mistake is reported in words the model can act on", async () => {
	const result = await buildCanvas(
		box(
			[{ type: "icon", name: "PiggyBank" }, { type: "chart", width: 100, height: 100, option: { series: [{ type: "sankeyx" }], toolbox: {} } }, text("看", "bg-[url(https://example.com/a.png)]")],
			"p-4 text-huge"
		)
	);
	expect(result.ok).toBe(false);
	const problems = result.ok ? [] : result.problems.join("\n");
	for (const expected of ["PiggyBank", "sankeyx", "toolbox", "text-huge", "圖片"]) expect(problems).toContain(expected);
});

test("broken JSON, a non-box root and too much text are refused", async () => {
	expect(await buildCanvas("{oops")).toMatchObject({ ok: false });
	expect(await buildCanvas(JSON.stringify(text("只有字")))).toMatchObject({ ok: false, problems: ["根節點必須是 box"] });
	expect(await buildCanvas(box([text("字".repeat(25)), text("字".repeat(25))]), { maxChars: 40 })).toMatchObject({ ok: false });
});

/** Measuring needs Chromium: CHROMIUM_PATH, or Google Chrome on a Mac. */
const browser = Boolean(process.env.CHROMIUM_PATH) || existsSync("/Applications/Google Chrome.app");
afterAll(() => closeCardBrowser());

test.skipIf(!browser)(
	"overflow and small text are measured in the browser; the plain card fits",
	async () => {
		const built = await Promise.all([
			buildCanvas(box([text("很長的字很長的字很長的字", "text-[96px]"), text("小", "text-sm")])),
			buildCanvas(cardLayout({ topic: "加班費怎麼算？", figure: "多67元", point: "平日加班，每小時至少多給", detail: "" }, plainPicture))
		]);
		const [overflowing, plain] = await checkCanvases(built.map(result => (result.ok ? result.canvas : { html: "", css: "" })));
		expect(overflowing!.join("\n")).toMatch(/超出 400×400 畫布下面/);
		expect(overflowing!.join("\n")).toMatch(/字級 14px/);
		expect(plain).toEqual([]);
		const narrow = (value: string, size: string) => box([text(value, size)], "w-[200px] p-0");
		const lines = await Promise.all([buildCanvas(narrow("全額補助全額", "text-[48px]")), buildCanvas(narrow("中低收入戶補一半費", "text-[24px] text-wrap"))]);
		const [wrapped, orphan] = await checkCanvases(lines.map(result => (result.ok ? result.canvas : { html: "", css: "" })));
		expect(wrapped!.join("\n")).toMatch(/大字斷成 2 行/);
		expect(orphan!.join("\n")).toMatch(/最後一行只剩「費」/);
		const tight = await buildCanvas(
			box([
				{
					type: "chart",
					width: 200,
					height: 100,
					option: {
						grid: { top: 0, bottom: 0, left: 0, right: 0 },
						xAxis: { type: "category", data: ["自付", "政府"] },
						yAxis: { show: false },
						series: [{ type: "bar", data: [600, 400], label: { show: true, position: "top" } }]
					}
				}
			])
		);
		const [clipped] = await checkCanvases([tight.ok ? tight.canvas : { html: "", css: "" }]);
		expect(clipped!.join("\n")).toMatch(/圖表文字「600」超出圖表範圍/);
	},
	30_000
);

test.skipIf(!browser)(
	"the longest words fit their card, and a picture too large for its place is reported",
	async () => {
		const words = { topic: "字".repeat(cardLength.topic), figure: "字".repeat(cardLength.figure), point: "字".repeat(cardLength.point), detail: "字".repeat(cardLength.detail) };
		const plain = await checkPicture(words, plainPicture);
		expect(plain.problems).toEqual([]);
		expect(plain.canvas!.html).toContain(words.figure);
		const large = await checkPicture(words, JSON.stringify({ type: "icon", name: "person", class: "size-80" }));
		expect(large.problems.join("\n")).toMatch(/被截掉/);
		expect((await checkPicture(words, JSON.stringify(text("字".repeat(17))))).problems.join()).toMatch(/文字太多/);
	},
	30_000
);
