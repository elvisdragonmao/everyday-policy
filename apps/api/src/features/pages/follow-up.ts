/**
 * A message after a completed answer. It may be about the page the user just read, or only make sense
 * together with the earlier turns. One model call either answers it from that page, pointing to the
 * sections used, or rewrites it to stand alone for the usual analysis (prompts/follow-up.md).
 */
import { pageSections } from "@everyday-policy/contracts";
import type { Pool } from "pg";
import type { ApiModels } from "../../validation.js";
import { runNative } from "../ai/native.js";
import { readPrompt } from "../ai/prompts.js";
import { choiceFor } from "../ai/settings.js";
import { punctuateAll } from "./assemble.js";
import { followUpSchema, jsonSchema, type FollowUp } from "./schema.js";

type Turn = ApiModels["ConversationTurn"];
type Page = ApiModels["PolicyPage"];
type Answer = ApiModels["PageAnswer"];

/** The pages a turn gave the user, the most specific first. */
function pagesOf({ generatedPageId, result }: Turn) {
	return [generatedPageId, result.answer?.pageId, ...result.policies.map(policy => policy.id)].filter(id => id !== undefined);
}

/** The page a follow-up is about: the one the user opened, if this conversation offered it, or else the latest offered. */
export function focusPage(turns: Turn[], opened?: string) {
	if (opened && turns.some(turn => pagesOf(turn).includes(opened))) return opened;
	return turns.toReversed().flatMap(pagesOf).at(0);
}

/** Keep the paragraphs that point to sections of this page. Their sources come from those sections. */
export function assembleAnswer(page: Page, output: FollowUp): Answer | undefined {
	const sections = new Map(pageSections(page).map(section => [section.anchor, section]));
	const cited = new Set<string>();
	const paragraphs = punctuateAll(output.paragraphs.map(({ text }) => text)).flatMap((text, index) => {
		const used = [...new Set(output.paragraphs[index]!.sections)].flatMap(anchor => sections.get(anchor) ?? []);
		if (!used.length) return [];
		for (const section of used) section.sourceIds.forEach(id => cited.add(id));
		return [{ text, sections: used.map(({ anchor, label, excerpt }) => ({ anchor, label, excerpt })) }];
	});
	if (output.kind !== "answer" || !paragraphs.length) return;
	return { pageId: page.policy.id, pageTitle: page.policy.title, paragraphs, documents: page.documents.filter(doc => cited.has(doc.id)) };
}

export async function followUp(
	db: Pool,
	input: { message: string; history: ApiModels["AnalysisTurn"][]; page?: Page; image?: ApiModels["AnalysisImage"] },
	signal: AbortSignal
): Promise<{ answer: Answer } | { standalone: string }> {
	const { page, message } = input;
	const [choice, prompt] = await Promise.all([choiceFor(db, "analysis"), readPrompt("follow-up.md")]);
	const raw = await runNative(
		choice.provider,
		prompt.text +
			"\n\n" +
			JSON.stringify({
				history: input.history.map(({ role, text }) => ({ role, text })),
				message,
				page: page ? { title: page.policy.title, asOf: page.asOf, sections: pageSections(page).map(({ anchor, label, text }) => ({ anchor, label, text })) } : null
			}),
		{ model: choice.model, effort: choice.effort, schema: jsonSchema(followUpSchema), timeoutMs: 60_000, signal, trace: "follow-up", image: input.image }
	);
	const output = followUpSchema.parse(raw);
	const answer = page && assembleAnswer(page, output);
	return answer ? { answer } : { standalone: output.message.trim() || message };
}
