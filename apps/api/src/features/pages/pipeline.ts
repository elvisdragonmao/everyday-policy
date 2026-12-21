import type { S3Client } from "@aws-sdk/client-s3";
/**
 * The question-to-page pipeline for programs: the same analysis and generation the web chat uses
 * (scope.ts, generate-page.ts), without a browser or a signed-in user. `pnpm policy analyze | page | pages
 * | eval-analysis` (policy-cli.ts) are thin wrappers around these functions.
 */
import type { Pool } from "pg";
import type { ApiModels } from "../../validation.js";
import { readPromptJson } from "../ai/prompts.js";
import { Catalog } from "../policies/catalog.js";
import { writeDigest } from "./digest.js";
import { followUp } from "./follow-up.js";
import { generateQuestionPage } from "./generate-page.js";
import { generatedPageSchema } from "./schema.js";
import { analyzeScope, generateChoice } from "./scope.js";
import { pageKey, readPage } from "./store.js";

type Result = ApiModels["AnalysisResult"];
type Event = ApiModels["GenerationEvent"];

/** One analysis turn: what the user said and what analysis answered. */
export type Turn = { said: string; result: Result };

export type Options = {
	photoStorage?: S3Client;
	/** Answers to give, in order, when analysis asks a clarifying question (matched to a choice label when one fits). */
	answers?: string[];
	/** When questions remain unanswered, skip them and generate with stated assumptions, as「直接幫我整理」does. */
	force?: boolean;
	signal?: AbortSignal;
	report?: (event: Event) => void;
};

function sameText(a: string, b: string) {
	return a.replace(/\s/g, "") === b.replace(/\s/g, "");
}

/**
 * Run analysis as the web chat does: send the question, and while analysis asks a clarifying question,
 * reply with the next given answer. Stops at a decision, or at a question no answer is left for (then
 * `force` replies「直接幫我整理」).
 */
export async function analyzeConversation(db: Pool, question: string, options: Options = {}) {
	const catalog = new Catalog(db, false);
	const answers = [...(options.answers ?? [])];
	const context: ApiModels["AnalysisTurn"][] = [];
	const turns: Turn[] = [];
	let said = question;
	let chosen: string | undefined;
	for (;;) {
		const result = await analyzeScope(
			db,
			catalog,
			{ description: said, input: "text", ...(chosen ? { answers: [chosen] } : {}), context: context.length <= 16 ? context : [...context.slice(0, 8), ...context.slice(-8)] },
			options.signal ?? new AbortController().signal
		);
		turns.push({ said, result });
		if (result.state !== "clarify" || !result.question) return turns;
		const answer = answers.shift();
		if (answer === undefined && !options.force) return turns;
		const choice = answer === undefined ? result.question.choices.find(item => item.id === generateChoice) : result.question.choices.find(item => sameText(item.label, answer));
		if (answer === undefined && (!choice || chosen === generateChoice)) return turns;
		context.push({ role: "user", text: said.slice(0, 600) }, { role: "assistant", text: result.question.prompt.slice(0, 600), state: "clarify" });
		said = choice?.label ?? answer!;
		chosen = choice?.id;
	}
}

/** From a message to its answer cards, as the web chat shows them. Nothing is saved. */
export async function digestFromMessage(db: Pool, message: string, options: Options = {}) {
	const turns = await analyzeConversation(db, message, options);
	const { state, plan, policies } = turns.at(-1)!.result;
	if ((state !== "generate" && state !== "results") || !plan) return { turns };
	const exact = state === "results" && policies[0] ? await readPage(db, new Catalog(db, false), policies[0].id) : undefined;
	const messages = turns.map((turn, index) => {
		const asked = index ? turns[index - 1]!.result.question?.prompt : undefined;
		return { text: turn.said, ...(asked ? { asked } : {}) };
	});
	const digest = await writeDigest(db, { plan, messages, startingSources: exact?.documents.slice(0, 12) }, { signal: options.signal, report: options.report });
	return { turns, digest };
}

export type PageOutcome =
	| { state: "created"; pageId: string; url: string; turns: Turn[] }
	| { state: "existing"; pageId: string; url: string; turns: Turn[] }
	| { state: "clarify"; question: string; choices: string[]; turns: Turn[] }
	| { state: "no_match"; turns: Turn[] };

/** From a question to a page: reuse an existing page that answers it, or generate and save a new one. */
export async function pageFromQuestion(db: Pool, question: string, options: Options = {}): Promise<PageOutcome> {
	const turns = await analyzeConversation(db, question, options);
	const last = turns.at(-1)!.result;
	if (last.state === "clarify") {
		return {
			state: "clarify",
			question: last.question?.prompt ?? last.reply ?? "請補充想了解的政策問題",
			choices: last.question?.choices.filter(choice => choice.id !== generateChoice).map(choice => choice.label) ?? [],
			turns
		};
	}
	if (last.state === "results" && last.policies[0]) {
		const id = last.policies[0].id;
		return { state: "existing", pageId: id, url: pagePath(id), turns };
	}
	if (last.state !== "generate" || !last.plan) return { state: "no_match", turns };
	const id = pageKey(await generateQuestionPage(db, last.plan, null, { signal: options.signal, report: options.report, photoStorage: options.photoStorage }));
	return { state: "created", pageId: id, url: pagePath(id), turns };
}

function pagePath(id: string) {
	return id.startsWith("page-") ? `/pages/${id.slice(5)}` : `/policies/${id}`;
}

/** One case of prompts/eval/analysis.jsonl: the conversation alternates user and assistant, starting and ending with the user. */
export type EvalCase = { name: string; conversation: string[]; expect: Result["state"][]; intent?: "analysis" | "overview" };

/** One case of prompts/eval/follow-up.jsonl: a message said after reading the example page, or after its cards only. */
export type FollowUpCase = { name: string; message: string; page: boolean; expect: "answer" | "new"; /** Text the rewritten message must contain. */ mentions?: string };

/** The follow-up step alone, on the example page (question-page.example.json), so results do not depend on the database's pages. */
export async function followUpFixed(db: Pool, item: FollowUpCase, signal?: AbortSignal) {
	const { title, category, summary, background, backgroundCharts, schemes } = await readPromptJson("question-page.example.json", generatedPageSchema);
	const page: ApiModels["PolicyPage"] = {
		schemaVersion: 1,
		policy: { id: "page-example", title, tags: [category] },
		asOf: "2026-01-01",
		summary,
		background,
		backgroundCharts,
		schemes,
		viewpoints: [],
		viewpointCharts: [],
		documents: [],
		relatedPolicies: []
	};
	const history: ApiModels["AnalysisTurn"][] = [
		{ role: "user", text: "房租好貴，有什麼補助" },
		{ role: "assistant", state: "generate", text: title }
	];
	return followUp(db, { message: item.message, history, page: item.page ? page : undefined }, signal ?? new AbortController().signal);
}

/** Analysis only, for a fixed conversation (no answers are invented): the decision on its last user message. */
export async function analyzeFixed(db: Pool, conversation: string[], signal?: AbortSignal) {
	const context: ApiModels["AnalysisTurn"][] = conversation
		.slice(0, -1)
		.map((text, index) => ({ role: index % 2 ? "assistant" : "user", state: index % 2 ? "clarify" : undefined, text: text.slice(0, 600) }));
	const said = conversation.at(-1)!;
	return analyzeScope(
		db,
		new Catalog(db, false),
		{ description: said, input: "text", context: context.length <= 16 ? context : [...context.slice(0, 8), ...context.slice(-8)] },
		signal ?? new AbortController().signal
	);
}
