/**
 * 懶人包: a few short cards that connect policy to what this user said. The model looks the evidence up with
 * the policy tools; the server keeps only cards that cite an official source (prompts/digest.md).
 */
import type { Pool } from "pg";
import { z } from "zod";
import type { ApiModels } from "../../validation.js";
import { runNative } from "../ai/native.js";
import { readPrompt, readPromptJson } from "../ai/prompts.js";
import { choiceFor } from "../ai/settings.js";
import { citable, punctuateAll } from "./assemble.js";
import { cardLength, digestSchema, jsonSchema, type GeneratedDigest } from "./schema.js";

type Digest = ApiModels["Digest"];
type Event = ApiModels["GenerationEvent"];

/** What the user said, and the clarifying question it answered, if any. */
export type Said = { text: string; asked?: string };
export type DigestInput = { plan: ApiModels["PagePlan"]; messages: Said[]; startingSources?: ApiModels["Citation"][] };

const rulesSchema = z.object({ cards: z.number().int().min(1).max(8) });
/** How many cards to write at most, from prompts/digest-rules.json. */
export const readDigestRules = () => readPromptJson("digest-rules.json", rulesSchema);

const noEvidence = "目前找到的官方資料還沒辦法回應這件事。你可以補充更多狀況，或生成深入分析頁面再查一次。";

/** Keep the cards whose citations are official documents in the database. */
export async function assembleDigest(db: Pool, generated: GeneratedDigest, options: { asOf: string; cards: number }): Promise<Digest> {
	const output = punctuateAll(generated);
	const documents = await citable(db, [...new Set(output.cards.flatMap(card => card.sourceIds))]);
	const cards = output.cards
		.flatMap(({ title, text, sourceIds: cited }) => {
			const sourceIds = [...new Set(cited)].filter(id => documents.has(id));
			return sourceIds.length ? [{ title, text, sourceIds }] : [];
		})
		.slice(0, options.cards);
	const cited = [...new Set(cards.flatMap(card => card.sourceIds))];
	return { cards, documents: cited.map(id => documents.get(id)!), asOf: options.asOf, ...(cards.length ? {} : { note: output.note.trim() || noEvidence }) };
}

export async function writeDigest(db: Pool, input: DigestInput, options: { signal?: AbortSignal; report?: (event: Event) => void } = {}): Promise<Digest> {
	const rules = await readDigestRules();
	const [choice, prompt] = await Promise.all([choiceFor(db, "generation"), readPrompt("digest.md", { cards: String(rules.cards) })]);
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
				assumptions: plan.assumptions ?? [],
				candidatePolicies,
				startingSources: (input.startingSources ?? []).map(({ id, title }) => ({ id, title }))
			}),
		{
			model: choice.model,
			effort: choice.effort,
			schema: jsonSchema(digestSchema(rules.cards, cardLength.asked)),
			tools: true,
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
	const digest = await assembleDigest(db, parsed.data, { asOf, cards: rules.cards });
	if (digest.cards.length < parsed.data.cards.length) console.error(JSON.stringify({ event: "digest_cards_removed", removed: parsed.data.cards.length - digest.cards.length }));
	return digest;
}
