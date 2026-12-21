import { searchIcons } from "./card-icons.js";
/**
 * check_card: a card-drawing model draws the picture of a card, calls this to render the whole card in a headless
 * browser, and fixes what is reported. Each checked picture is saved in POLICY_TOOL_DIR under the ID it returns, so
 * the model answers with that ID instead of writing the picture out again (see digest.ts). Only runs started with
 * `tools: "cards"` get this tool and search_icons (see ai/native.ts).
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildCanvas, canvasSize, cardLayout, pictureChars, pictureNode, plainPicture, type Canvas, type CardWords } from "./card-canvas.js";
import { checkCanvases, closeCardBrowser } from "./card-check.js";

/** The words of the card being drawn, for check_card. */
export const cardWordsFile = (directory: string) => join(directory, "card.json");

export async function checkRenderer() {
	const result = await checkPicture({ topic: "排版測試", figure: "3", point: "測試字卡", detail: "測試用文字" }, plainPicture);
	if (!result.canvas || result.problems.length) throw new Error("Renderer probe card failed");
}

/** Build one card around its picture and find everything wrong with it: its JSON, names and classes, then how it renders. */
export async function checkPicture(words: CardWords, picture: string, excluded?: string[]): Promise<{ canvas?: Canvas; problems: string[] }> {
	try {
		JSON.parse(picture);
	} catch (error) {
		return { problems: [`picture 不是正確的 JSON：${error instanceof Error ? error.message : String(error)}`] };
	}
	const chars = [...Object.values(words).join("")].length;
	const built = await buildCanvas(cardLayout(words, picture), { maxChars: chars + pictureChars, excluded });
	if (!built.ok) return { problems: built.problems };
	const [rendered] = await checkCanvases([built.canvas]);
	return { canvas: built.canvas, problems: rendered! };
}

/** A picture check_card saved: what the model sent, and what was wrong with it then. */
export type CheckedPicture = { picture: string; problems: string[] };
export const checkedPictureFile = (directory: string, id: string) => join(directory, `${id.replace(/[^\w-]/g, "")}.json`);

export function cardToolDefinitions(directory: string | undefined) {
	let checked = 0;
	return [
		{
			name: "search_icons",
			description: "從已安裝的 Phosphor 目錄查詢可用圖示與樣式。可用中文政策主題、英文標籤或名稱。空字串搭配 offset 可逐頁瀏覽。",
			inputSchema: {
				type: "object",
				properties: { keyword: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 25 }, offset: { type: "integer", minimum: 0 } },
				required: ["keyword"],
				additionalProperties: false
			},
			run: async (_db: unknown, input: Record<string, unknown>) =>
				searchIcons(
					String(input.keyword ?? ""),
					typeof input.limit === "number" && Number.isInteger(input.limit) ? Math.max(1, Math.min(input.limit, 25)) : 10,
					typeof input.offset === "number" && Number.isSafeInteger(input.offset) ? Math.max(0, input.offset) : 0
				)
		},
		{
			name: "check_card",
			description: `把 picture 放進 ${canvasSize}×${canvasSize} 的字卡，實際排版後回報 JSON、Tailwind class、Phosphor icon、ECharts 圖表的錯誤，以及超出範圍、被截掉、字太小或斷行不好的節點。picture 在整張卡裡是節點 ${pictureNode}。每次都會回傳 layoutId；ok 為 true 時，最後答案寫這個 layoutId 就好，不用再寫一次 picture。`,
			inputSchema: { type: "object", properties: { picture: { type: "string", description: "圖的 JSON 字串" } }, required: ["picture"] },
			run: async (_db: unknown, input: Record<string, unknown>) => {
				if (!directory) throw new Error("check_card needs POLICY_TOOL_DIR");
				const picture = String(input.picture ?? "");
				const { excluded, ...words } = JSON.parse(await readFile(cardWordsFile(directory), "utf8")) as CardWords & { excluded?: string[] };
				const { problems } = await checkPicture(words, picture, excluded);
				const layoutId = `L${++checked}`;
				await writeFile(checkedPictureFile(directory, layoutId), JSON.stringify({ picture, problems } satisfies CheckedPicture));
				return problems.length ? { ok: false, layoutId, problems } : { ok: true, layoutId };
			}
		}
	] as const;
}

export { closeCardBrowser };
