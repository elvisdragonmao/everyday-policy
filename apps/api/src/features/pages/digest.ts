import { record } from "../../diagnostics.js";
import { searchIcons } from "./card-icons.js";
/**
 * 懶人包: a few short cards that connect policy to what this user said. The model looks the evidence up with
 * the policy tools; the server keeps only cards that cite an official source (prompts/digest.md).
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { z } from "zod";
import type { ApiModels } from "../../validation.js";
import { effortSchema, runNative } from "../ai/native.js";
import { readPrompt, readPromptJson } from "../ai/prompts.js";
import { choiceFor } from "../ai/settings.js";
import { citable, punctuateAll } from "./assemble.js";
import { colors, pictureChars, plainPicture, type Canvas, type CardWords } from "./card-canvas.js";
import { cardWordsFile, checkedPictureFile, checkPicture, checkRenderer, type CheckedPicture } from "./card-tools.js";
import { cardDrawSchema, digestSchema, jsonSchema, type GeneratedDigest } from "./schema.js";

type Digest = ApiModels["Digest"];
type Event = ApiModels["GenerationEvent"];

/** What the user said, and the clarifying question it answered, if any. */
export type Said = { text: string; asked?: string };
export type DigestInput = { plan: ApiModels["PagePlan"]; messages: Said[]; startingSources?: ApiModels["Citation"][] };

const rulesSchema = z.object({
	cards: z.number().int().min(1).max(8),
	drawWith: z.enum(["analysis", "generation"]).default("generation"),
	drawEffort: effortSchema.default("low")
});
/**
 * From prompts/digest-rules.json: how many cards to write at most, which model setting draws them (analysis or
 * generation), and how hard that model thinks while drawing (the setting's own effort is for its main task).
 */
export const readDigestRules = () => readPromptJson("digest-rules.json", rulesSchema);

const noEvidence = "目前找到的官方資料還沒辦法回應這件事。你可以補充更多狀況，或生成深入分析頁面再查一次。";

/** What a card is drawn from: its words, and the evidence notes behind them. */
type Visual = GeneratedDigest["cards"][number]["visual"];
type CardPlan = { topic: string; visual: Visual; icon?: string };
export type CardToDraw = {
	visual?: Visual;
	iconQuery?: string;
	iconCandidates?: string[];
	group?: CardPlan[];
	index?: number;
	words: CardWords;
	evidence: string;
	chartPreference?: ApiModels["PagePlan"]["chartPreference"];
	chartOptions?: ApiModels["ChartOptions"];
};

const ending = /[，。；、]+$/;

/** Keep the cards whose citations are official documents in the database: the digest to store, and what each of its cards is drawn from. */
export async function assembleDigest(db: Pool, generated: GeneratedDigest, options: { asOf: string; cards: number }): Promise<{ digest: Digest; toDraw: CardToDraw[] }> {
	const output = punctuateAll(generated);
	const documents = await citable(db, [...new Set(output.cards.flatMap(card => card.sourceIds))]);
	const kept = output.cards
		.flatMap(({ sourceIds: cited, evidence, visual, iconQuery, topic, figure, point, detail }) => {
			const sourceIds = [...new Set(cited)].filter(id => documents.has(id));
			const words = { topic, figure, point: point.replace(ending, ""), detail: detail.replace(ending, "") };
			return sourceIds.length ? [{ sourceIds, evidence, words, visual, iconQuery }] : [];
		})
		.slice(0, options.cards);
	// The same words as text, for screen readers and for later messages in the conversation.
	const cards = kept.map(({ words, sourceIds }) => ({ title: words.topic, text: [words.figure, words.point, words.detail].filter(Boolean).join("，") + "。", sourceIds }));
	const cited = [...new Set(cards.flatMap(card => card.sourceIds))];
	return {
		digest: { cards, documents: cited.map(id => documents.get(id)!), asOf: options.asOf, ...(cards.length ? {} : { note: output.note.trim() || noEvidence }) },
		toDraw: kept.map(({ words, evidence, visual, iconQuery }) => ({ words, evidence, visual, iconQuery }))
	};
}

/** Plan only cited cards. Pick distinct suggestions before drawing in parallel. */
export function planCards(cards: CardToDraw[], chartPreference?: CardToDraw["chartPreference"], chartOptions?: CardToDraw["chartOptions"]): CardToDraw[] {
	const used = new Set<string>();
	const planned = cards.map((card, index) => {
		const { topic, figure, point, detail } = card.words;
		const names = [...new Set([card.iconQuery, topic, point + " " + detail + " " + figure].flatMap(query => (query ? searchIcons(query, 8).icons.map(icon => icon.name) : [])))];
		const icon = names.find(name => !used.has(name)) ?? names[0];
		if (icon) used.add(icon);
		const iconCandidates = icon ? [icon, ...names.filter(name => name !== icon).slice(0, 7)] : [];
		const preferred = chartOptions?.preferred[index] ?? (index === 0 ? chartPreference : undefined);
		const proposed = card.visual ?? preferred;
		const excluded = chartOptions?.excluded.some(kind => kind === proposed);
		const visual: Visual = excluded || !proposed ? "icon" : proposed;
		return { ...card, chartPreference, chartOptions, index: index + 1, iconCandidates, visual };
	});
	const group = planned.map(card => ({ topic: card.words.topic, visual: card.visual, icon: card.iconCandidates[0] }));
	return planned.map(card => ({ ...card, group }));
}

/** One drawing attempt: given the card and, after a failed attempt, that picture and its problems, the picture the model checked. */
export type Draw = (card: CardToDraw, previous?: CheckedPicture) => Promise<CheckedPicture>;

const drawAttempts = 2;

/**
 * A canvas for each card, drawn in parallel. The server checks each picture again; one that is invalid or does not
 * fit is drawn again with what is wrong, up to drawAttempts in all. After that the card gets a plain icon, so its
 * words are never lost.
 */
export async function drawCards(cards: CardToDraw[], draw: Draw, signal?: AbortSignal): Promise<(Canvas | undefined)[]> {
	if (!cards.length) return [];
	signal?.throwIfAborted();
	// Keep the already verified words and citations when the browser is unavailable.
	// No drawing calls should be billed while rendering is down.
	try {
		await checkRenderer();
	} catch (error) {
		record("card_text_only", "error", { stage: "card_rendering", count: cards.length }, error);
		return cards.map(() => undefined);
	}
	return Promise.all(
		cards.map(async card => {
			let previous: CheckedPicture | undefined;
			for (let attempt = 1; attempt <= drawAttempts; attempt++) {
				signal?.throwIfAborted();
				if (attempt > 1) record("card_retry", "info", { stage: "card_drawing", attempt });
				try {
					const { picture } = await draw(card, previous);
					const result = await checkPicture(card.words, picture, card.chartOptions?.excluded);
					if (result.canvas && !result.problems.length) return result.canvas;
					previous = { picture, problems: result.problems };
					record("card_rejected", "warn", { stage: "card_layout", attempt, count: result.problems.length });
				} catch (error) {
					signal?.throwIfAborted();
					record("card_draw_failed", "warn", { stage: "card_drawing", attempt }, error);
				}
			}
			try {
				const plain = await checkPicture(card.words, plainPicture);
				if (!plain.canvas || plain.problems.length) throw new Error("The plain card cannot be built");
				record("card_plain", "warn", { stage: "card_rendering" });
				return plain.canvas;
			} catch (error) {
				record("card_text_only", "error", { stage: "card_rendering" }, error);
				return undefined;
			}
		})
	);
}

type Choice = Awaited<ReturnType<typeof choiceFor>>;

/** Ask the model to draw the picture of one card (prompts/card-draw.md). It answers with the ID of a picture check_card saved. */
async function drawWithModel(choice: Choice, card: CardToDraw, previous: CheckedPicture | undefined, signal?: AbortSignal): Promise<CheckedPicture> {
	const { accent, muted, ink, second } = colors;
	const layoutRules = await readPrompt("card-layout.md", { accent, muted, ink, second, chars: String(pictureChars) });
	const prompt = await readPrompt("card-draw.md", { layout: layoutRules.text });
	const toolDir = await mkdtemp(join(tmpdir(), "everyday-policy-card-"));
	try {
		await writeFile(cardWordsFile(toolDir), JSON.stringify({ ...card.words, excluded: card.chartOptions?.excluded }));
		const output = await runNative(
			choice.provider,
			prompt.text +
				"\n\n## 這張卡\n" +
				JSON.stringify({
					...card.words,
					evidence: card.evidence,
					chartPreference: card.chartPreference,
					chartOptions: card.chartOptions,
					group: card.group,
					index: card.index,
					iconCandidates: card.iconCandidates,
					...(previous ? { previous } : {})
				}),
			{
				model: choice.model,
				effort: choice.effort,
				schema: jsonSchema(cardDrawSchema),
				tools: "cards",
				toolDir,
				timeoutMs: 2 * 60_000,
				signal,
				trace: "digest-draw"
			}
		);
		const { layoutId } = cardDrawSchema.parse(output);
		const saved = await readFile(checkedPictureFile(toolDir, layoutId), "utf8").catch(() => {
			throw new Error(`The model answered with a layout ID check_card never gave: ${layoutId}`);
		});
		return JSON.parse(saved) as CheckedPicture;
	} finally {
		await rm(toolDir, { recursive: true, force: true });
	}
}

export async function writeDigest(db: Pool, input: DigestInput, options: { signal?: AbortSignal; report?: (event: Event) => void } = {}): Promise<Digest> {
	const rules = await readDigestRules();
	const [choice, drawChoice, prompt] = await Promise.all([
		choiceFor(db, "generation"),
		choiceFor(db, rules.drawWith).then(choice => ({ ...choice, effort: rules.drawEffort })),
		readPrompt("digest.md", { cards: String(rules.cards) })
	]);
	const { plan } = input;
	const { rows: candidatePolicies } = await db.query<{ id: string; name: string; summary: string | null }>(
		"SELECT id::text, name, short_summary AS summary FROM policy WHERE id = ANY($1::bigint[]) ORDER BY array_position($1::bigint[], id)",
		[plan.policyIds]
	);
	const asOf = new Date().toISOString().slice(0, 10);
	const schema = digestSchema(rules.cards);
	const report = options.report ?? (() => {});
	report({ type: "progress", stage: "policies", percent: 5, message: "找到相關政策" });
	let calls = 0;
	const output = await runNative(
		choice.provider,
		prompt.text +
			"\n\n## 這次的輸入\n" +
			JSON.stringify({
				today: asOf,
				messages: input.messages,
				issue: plan.question,
				aspect: plan.aspect ?? "",
				chartPreference: plan.chartPreference,
				chartOptions: plan.chartOptions,
				intent: plan.intent,
				assumptions: plan.assumptions ?? [],
				candidatePolicies,
				startingSources: (input.startingSources ?? []).map(({ id, title }) => ({ id, title }))
			}),
		{
			model: choice.model,
			effort: choice.effort,
			schema: jsonSchema(schema),
			tools: db,
			timeoutMs: 4 * 60_000,
			signal: options.signal,
			onEvent: event =>
				report(
					event.kind === "writing"
						? { type: "progress", stage: "writing", percent: 85, message: "整理成字卡" }
						: { type: "progress", stage: "evidence", percent: Math.min(75, 10 + ++calls * 12), message: "查證官方資料" }
				),
			trace: "digest"
		}
	);
	const parsed = schema.safeParse(output);
	if (!parsed.success) throw new Error(`Model output does not match the digest schema: ${parsed.error.issues[0]?.message ?? "invalid"}`);
	const written = Date.now();
	const { digest, toDraw } = await assembleDigest(db, parsed.data, { asOf, cards: rules.cards });
	if (digest.cards.length < parsed.data.cards.length) record("cards_removed", "warn", { stage: "citations", count: parsed.data.cards.length - digest.cards.length });
	report({ type: "progress", stage: "checking", percent: 90, message: "畫成圖卡" });
	const canvases = await drawCards(planCards(toDraw, plan.chartPreference, plan.chartOptions), (card, previous) => drawWithModel(drawChoice, card, previous, options.signal), options.signal);
	options.signal?.throwIfAborted();
	record("cards_rendered", "info", { stage: "card_rendering", duration_ms: Date.now() - written, count: digest.cards.length });
	return { ...digest, cards: digest.cards.map((card, index) => (canvases[index] ? { ...card, canvas: canvases[index] } : card)) };
}
