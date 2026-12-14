import type { Pool } from "pg";
import type { ApiModels } from "../../validation.js";
import { questionPage, searchQuestionPages } from "../pages/store.js";
import type { Card, Catalog, Published } from "./catalog.js";
import { focusQuestion } from "./demo.js";

type Input = ApiModels["AnalysisRequest"];
type Result = ApiModels["AnalysisResult"];
type Question = ApiModels["FocusQuestion"];
const noMatch: Result = { state: "no_match", policies: [] };

function normalized(text: string) {
	return text.normalize("NFKC").toLowerCase().trim();
}

function ranked(records: Published[], query: string) {
	const normalizedQuery = normalized(query);
	return records
		.map(({ page, searchText, keywords: known }) => {
			const title = normalized(page.policy.title);
			const terms = new Set([...known, ...page.policy.tags].map(normalized).filter(value => value.length > 1));
			let score = 0;
			if (normalizedQuery && (searchText.includes(normalizedQuery) || normalizedQuery.includes(title))) score += 6;
			for (const term of terms) if (normalizedQuery.includes(term)) score += 2;
			return { card: page.policy, score };
		})
		.filter(entry => entry.score > 0)
		.sort((a, b) => b.score - a.score);
}

function choices(cards: Card[]): Question {
	return { prompt: "你想了解哪一件事？", choices: cards.slice(0, 4).map(card => ({ id: card.id, label: card.title })) };
}

/** Keyword analysis over published pages: used when no AI account is signed in or the model fails. */
export async function analyze(catalog: Catalog, input: Input, db?: Pool): Promise<Result> {
	const records: Published[] = [];
	for await (const entry of catalog.scan()) records.push(entry);
	const published = new Map(records.map(({ page }) => [page.policy.id, page.policy]));
	const answers = input.answers ?? [];
	const chosen = await Promise.all(
		answers.map(async answer => {
			const policy = published.get(answer);
			if (policy || !db || !/^page-[1-9]\d{0,17}$/.test(answer)) return policy;
			return (await questionPage(db, answer))?.policy;
		})
	);
	const selected = chosen.filter(card => card !== undefined);
	const query = [input.description, ...answers, ...(input.context ?? []).filter(turn => turn.role === "user").map(turn => turn.text)].join(" ").trim();
	const direct = ranked(records, query).map(entry => entry.card);
	if (selected.length) return { state: "results", policies: [...new Map(selected.map(card => [card.id, card])).values()] };
	const demoMatches = records.filter(entry => entry.demoKey);
	const healthExample = query.includes("健保") && demoMatches.some(entry => entry.demoKey === "senior-health");
	if (healthExample && !answers.length && !/修法進度|目前有哪些健保費補助/.test(input.description)) {
		if (!input.context?.length) return { state: "clarify", question: focusQuestion, policies: [] };
	}
	if (healthExample && answers.some(answer => focusQuestion.choices.some(choice => choice.id === answer))) {
		const ids = ["senior-health", "pension", "care"];
		return { state: "results", policies: ids.flatMap(id => demoMatches.filter(entry => entry.demoKey === id).map(entry => entry.page.policy)) };
	}
	let matches = direct;
	if (!matches.length && query && published.size) {
		const ids = await catalog.matchText(query, [...published.keys()]);
		matches = ids.flatMap(id => {
			const policy = published.get(id);
			return policy ? [policy] : [];
		});
	}
	if (db && query && !matches.length) {
		const pages = await searchQuestionPages(db, query, 4);
		matches = pages.map(page => page.card);
	}
	if (matches.length === 1) return { state: "results", policies: matches };
	if (matches.length > 1) return { state: "clarify", question: choices(matches), policies: [] };
	if (input.image && !query && demoMatches.length >= 2) return { state: "clarify", question: choices(demoMatches.map(row => row.page.policy)), policies: [] };
	return noMatch;
}
