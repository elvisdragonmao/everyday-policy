import type { ApiModels } from "../../validation.js";
import type { AiService } from "../ai/service.js";
import type { Card, Catalog, Published } from "./catalog.js";
import { focusQuestion } from "./demo.js";

type Input = ApiModels["AnalysisRequest"];
type Result = ApiModels["AnalysisResult"];
type Question = ApiModels["FocusQuestion"];
const noMatch: Result = { state: "no_match", policies: [] };

function normalized(text: string) {
	return text.normalize("NFKC").toLowerCase().trim();
}

function ranked(records: Published[], query: string, keywords: string[], dbRanks: Map<string, number>) {
	const normalizedQuery = normalized(query);
	return records
		.map(({ page, searchText, keywords: known }) => {
			const title = normalized(page.policy.title);
			const terms = new Set([...known, ...page.policy.tags].map(normalized).filter(value => value.length > 1));
			let score = dbRanks.get(page.policy.id) ?? 0;
			if (normalizedQuery && (searchText.includes(normalizedQuery) || normalizedQuery.includes(title))) score += 6;
			for (const term of terms) if (normalizedQuery.includes(term)) score += 2;
			for (const term of keywords) if (searchText.includes(normalized(term))) score += 1;
			return { card: page.policy, score };
		})
		.filter(entry => entry.score > 0)
		.sort((a, b) => b.score - a.score);
}

function choices(cards: Card[]): Question {
	return { prompt: "你想了解哪一件事？", choices: cards.slice(0, 4).map(card => ({ id: card.id, label: card.title })) };
}

export async function analyze(catalog: Catalog, ai: AiService, input: Input): Promise<Result> {
	const records: Published[] = [];
	for await (const entry of catalog.scan()) records.push(entry);
	const published = new Map(records.map(({ page }) => [page.policy.id, page.policy]));
	const answers = input.answers ?? [];
	const chosen = answers.map(answer => published.get(answer)).filter(card => card !== undefined);
	if (chosen.length) return { state: "results", policies: [...new Set(chosen)] };
	if (ai.mode === "mock") {
		const demoMatches = records.filter(entry => entry.demoKey);
		const healthExample = input.description.includes("健保") && demoMatches.some(entry => entry.demoKey === "senior-health");
		if (healthExample && !answers.length && !/修法進度|目前有哪些健保費補助/.test(input.description)) {
			return { state: "clarify", question: focusQuestion, policies: [] };
		}
		if (healthExample && answers.some(answer => focusQuestion.choices.some(choice => choice.id === answer))) {
			const ids = ["senior-health", "pension", "care"];
			return { state: "results", policies: ids.flatMap(id => demoMatches.filter(entry => entry.demoKey === id).map(entry => entry.page.policy)) };
		}
		const question = [input.description, ...answers].join(" ");
		const matches = ranked(records, question, [], new Map()).map(entry => entry.card);
		if (matches.length === 1) return { state: "results", policies: matches };
		if (matches.length > 1) return { state: "clarify", question: choices(matches), policies: [] };
		if (input.image && records.length >= 2) return { state: "clarify", question: choices(records.map(row => row.page.policy)), policies: [] };
		return noMatch;
	}

	const snapshots = records.filter(entry => entry.hasEmbedding).map(entry => entry.snapshotId);
	const searched = new Set<string>();
	let candidates: Card[] = [];
	let question: Question | undefined;
	for (let attempt = 1; attempt <= 3; attempt++) {
		const rewritten = await ai.rewrite(
			{ ...input, image: attempt === 1 ? input.image : undefined },
			attempt,
			candidates.map(card => card.title)
		);
		if (rewritten.clarification) {
			question = {
				prompt: rewritten.clarification.prompt,
				choices: [...new Set(rewritten.clarification.choices.map(choice => choice.label.trim()))].filter(Boolean).map(label => ({ id: label, label }))
			};
		}
		const query = normalized(rewritten.query);
		if (!query || searched.has(query)) break;
		searched.add(query);
		const vector = snapshots.length ? await ai.embed(query) : undefined;
		const dbRanks = await catalog.rank(rewritten.keywords, [...published.keys()], snapshots, vector);
		const scores = ranked(records, query, rewritten.keywords, dbRanks);
		if (scores.length) candidates = scores.slice(0, 5).map(entry => entry.card);
		const best = scores[0];
		const next = scores[1];
		if (best && best.score >= 3 && (!next || best.score >= next.score * 1.4) && !rewritten.clarification) {
			return { state: "results", policies: [best.card] };
		}
		if (question && !answers.length) break;
	}
	if (question && question.choices.length >= 2) return { state: "clarify", question, policies: [] };
	if (candidates.length > 1) return { state: "clarify", question: choices(candidates), policies: [] };
	return noMatch;
}
