import type { Pool } from "pg";
import type { ApiModels } from "../../validation.js";
import { assemblePage } from "./assemble.js";
import type { GeneratedPage } from "./schema.js";
import { saveQuestionPage } from "./store.js";

type Crisis = ApiModels["CrisisCard"];
type Quiz = ApiModels["QuizQuestion"];
type Timeline = ApiModels["TimelineCard"];
type Source = ApiModels["Citation"];
type Article = Pick<GeneratedPage, "summary" | "background" | "schemes"> & {
	id: string;
	title: string;
	question: string;
	category: GeneratedPage["category"];
	asOf: string;
	policyIds: string[];
	historical?: boolean;
};

const paragraph = (text: string, sources: Source[]) => ({ text, sourceIds: [...new Set(sources.map(source => source.id))] });
function category(domain: string): GeneratedPage["category"] {
	switch (domain) {
		case "職場勞動":
			return "勞動就業";
		case "居住租屋":
		case "交通運輸":
			return "居住交通";
		case "家庭照顧":
			return "社會福利";
		case "醫療健康":
			return "醫療健康";
		case "教育校園":
			return "教育文化";
		case "環境生活":
			return "環境能源";
		case "人身與平等權益":
		case "公共服務":
			return "治理法制";
		case "消費購物":
			return "財政經濟";
		default:
			return "其他";
	}
}

function crisisArticle(card: Crisis): Article {
	return {
		id: card.id,
		title: card.back.title,
		question: card.front.coreProblem,
		category: category(card.category.lifeDomain),
		asOf: card.asOf,
		policyIds: card.back.solutions.map(solution => solution.policy.id),
		summary: card.back.solutions.map(solution => paragraph(solution.action, solution.sources)),
		background: card.back.solutions.map(solution => paragraph(solution.eligibility, solution.sources)),
		schemes: card.back.solutions.map(solution => ({
			title: solution.policy.name,
			state: solution.solutionType,
			description: solution.limitations,
			steps: [],
			sourceIds: paragraph(solution.action, solution.sources).sourceIds
		}))
	};
}

function quizArticle(quiz: Quiz): Article {
	const choices = quiz.options.map(option => option.feedback);
	return {
		id: quiz.id,
		title: quiz.policy.name,
		question: quiz.question,
		category: category(quiz.category.lifeDomain),
		asOf: quiz.asOf,
		policyIds: [quiz.policy.id],
		summary: choices.map(item => paragraph(item.policyExplanation, item.sources)),
		background: choices.map(item => paragraph(item.everydayRelevance, item.sources)),
		schemes: choices.map(item => ({
			title: item.title,
			state: quiz.policyStatus.status,
			description: item.suggestedActionOrTradeoff,
			steps: [],
			sourceIds: paragraph(item.title, item.sources).sourceIds
		}))
	};
}

function timelineArticle(card: Timeline): Article {
	const { before, change, now } = card.story;
	return {
		id: card.id,
		title: card.home.title,
		question: card.story.eventTitle,
		historical: true,
		category: category(card.category.lifeDomain),
		asOf: card.asOf,
		policyIds: [card.policy.id],
		summary: [paragraph(change.text, change.sources)],
		background: [paragraph(before.text, before.sources), paragraph(now.text, now.sources)],
		schemes: [
			{
				title: card.policy.name,
				state: card.policy.status,
				description: card.policy.statusNote,
				steps: [],
				sourceIds: paragraph(card.policy.statusNote, card.policy.statusSources).sourceIds
			}
		]
	};
}

/** Publish companion pages from already reviewed content, retaining its official citations. */
export async function publishDailyPages(db: Pool) {
	const [cards, quiz, timeline] = await Promise.all([
		db.query<{ content_json: Crisis }>("SELECT content_json FROM crisis_card WHERE status = 'approved' ORDER BY id"),
		db.query<{ content_json: Quiz }>("SELECT content_json FROM quiz_question WHERE status = 'approved' ORDER BY id"),
		db.query<{ content_json: Timeline }>("SELECT content_json FROM timeline_card WHERE status = 'approved' ORDER BY id")
	]);
	const articles = [...cards.rows.map(row => crisisArticle(row.content_json)), ...quiz.rows.map(row => quizArticle(row.content_json)), ...timeline.rows.map(row => timelineArticle(row.content_json))];
	for (const article of articles) {
		await saveQuestionPage(db, {
			...article,
			publicationKey: "daily:" + article.id,
			intent: "analysis",
			model: "reviewed-content",
			promptVersion: "daily-analysis-v1",
			createdBy: null,
			build: async id =>
				(
					await assemblePage(
						db,
						id,
						{ ...article, backgroundCharts: [], relatedPolicyIds: article.policyIds },
						{
							asOf: article.asOf,
							state: article.historical ? "政策沿革" : "議題分析",
							historical: article.historical
						}
					)
				).page
		});
	}
	return { pages: articles.length };
}
