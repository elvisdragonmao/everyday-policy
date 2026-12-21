import type { S3Client } from "@aws-sdk/client-s3";
import { policyCategories } from "@everyday-policy/contracts";
import type { Pool } from "pg";
import type { ApiModels } from "../../validation.js";
import { runNative, type NativeEvent } from "../ai/native.js";
import { readPrompt, readPromptJson } from "../ai/prompts.js";
import { choiceFor } from "../ai/settings.js";
import { findQuestionCover } from "../policies/commons-photo.js";
import { pageWithPhoto } from "../policies/photo-covers.js";
import { findUnsplashCover } from "../policies/unsplash-cover.js";
import { assemblePage } from "./assemble.js";
import { generatedPageSchema, jsonSchema } from "./schema.js";
import { publishedQuestionId, questionPublicationKey, saveQuestionPage } from "./store.js";
import { hasPolicyTopic } from "./topic.js";

type Plan = ApiModels["PagePlan"];
type Event = ApiModels["GenerationEvent"];
/** The generation prompt (prompts/question-page.md) with its categories and example page (question-page.example.json). */
export async function questionPagePrompt() {
	const example = await readPromptJson("question-page.example.json", generatedPageSchema);
	return readPrompt("question-page.md", { categories: policyCategories.join("、"), example: JSON.stringify(example) });
}

const evidenceTools = new Set(["search_documents", "search_laws", "search_statistics"]);

/** Progress from the model's tool calls: finding policies, then tracing documents, laws and statistics, then writing. */
function progressReporter(report: (event: Event) => void) {
	let calls = 0;
	let stage: Event["stage"] = "policies";
	return (event: NativeEvent) => {
		if (event.kind === "writing") {
			stage = "writing";
			report({ type: "progress", stage, percent: 80, message: "生成分析頁" });
			return;
		}
		calls++;
		if (stage === "policies" && evidenceTools.has(event.name)) stage = "evidence";
		report({ type: "progress", stage, percent: Math.min(75, 10 + calls * 5), message: stage === "policies" ? "找到相關政策" : "追溯相關法規與統計數據" });
	};
}

/**
 * Write, check and save one question page from an analysis plan. The web flow (routes.ts) and programs
 * (pipeline.ts, `pnpm policy page`) both come here. `accountId` is the requesting user, or null for a program.
 */
export async function generateQuestionPage(
	db: Pool,
	plan: Plan,
	accountId: string | null,
	options: { signal?: AbortSignal; report?: (event: Event) => void; photoStorage?: S3Client; startingSources?: ApiModels["Citation"][] } = {}
) {
	if (!hasPolicyTopic(plan.title) || !hasPolicyTopic(plan.question)) throw new Error("Generation requires a concrete policy question");
	const { signal } = options;
	const publicationKey = questionPublicationKey(plan);
	const existing = await publishedQuestionId(db, publicationKey);
	if (existing) return existing;
	const report = options.report ?? (() => {});
	const [choice, prompt] = await Promise.all([choiceFor(db, "generation"), questionPagePrompt()]);
	report({ type: "progress", stage: "policies", percent: 5, message: "找到相關政策" });

	const { rows: candidates } = await db.query<{ id: string; name: string; summary: string | null }>(
		"SELECT id::text, name, short_summary AS summary FROM policy WHERE id = ANY($1::bigint[]) ORDER BY array_position($1::bigint[], id)",
		[plan.policyIds]
	);
	const asOf = new Date().toISOString().slice(0, 10);
	const input = {
		today: asOf,
		question: plan.question,
		draftTitle: plan.title,
		chartPreference: plan.chartPreference,
		chartOptions: plan.chartOptions,
		aspect: plan.aspect ?? "",
		intent: plan.intent,
		assumptions: plan.assumptions ?? [],
		suggestedCategory: plan.category,
		candidatePolicies: candidates,
		startingSources: (options.startingSources ?? []).map(({ id, title }) => ({ id, title }))
	};
	const output = await runNative(choice.provider, prompt.text + "\n\n## 這次的問題\n" + JSON.stringify(input), {
		model: choice.model,
		effort: choice.effort,
		schema: jsonSchema(generatedPageSchema),
		tools: db,
		timeoutMs: 8 * 60_000,
		signal,
		onEvent: progressReporter(report),
		trace: "question-page"
	});
	const parsed = generatedPageSchema.safeParse(output);
	if (!parsed.success) throw new Error(`Model output does not match the page schema: ${parsed.error.issues[0]?.message ?? "invalid"}`);

	if (!hasPolicyTopic(parsed.data.title)) throw new Error("The generated title has no concrete topic");

	report({ type: "progress", stage: "photo", percent: 86, message: "尋找政策主題照片" });
	const photo = {
		title: parsed.data.title,
		category: parsed.data.category,
		queries: parsed.data.coverQueries?.length ? parsed.data.coverQueries : [parsed.data.title],
		categories: parsed.data.coverCategories
	};
	const cover =
		(await findUnsplashCover(db, { ...photo, queries: parsed.data.coverQueries ?? [] }, signal)) ?? (options.photoStorage && (await findQuestionCover(db, options.photoStorage, photo, signal)));
	report({ type: "progress", stage: "checking", percent: 92, message: "檢查引用與數據" });
	let built: Awaited<ReturnType<typeof assemblePage>> | undefined;
	const id = await saveQuestionPage(db, {
		publicationKey,
		title: parsed.data.title,
		question: plan.question,
		aspect: plan.aspect,
		intent: plan.intent,
		category: parsed.data.category,
		policyIds: [...new Set([...plan.policyIds, ...parsed.data.relatedPolicyIds])],
		model: choice.model ? `${choice.provider}:${choice.model}` : choice.provider,
		promptVersion: prompt.version,
		createdBy: accountId,
		build: async reserved => {
			built = await assemblePage(db, reserved, parsed.data, { asOf, chartOptions: plan.chartOptions, state: plan.intent === "overview" ? "議題概覽" : "議題分析" });
			return pageWithPhoto(built.page, cover);
		}
	});
	console.info(JSON.stringify({ event: "question_cover_result", questionPage: id, found: Boolean(cover) }));
	const removed = built!.removed;
	if (removed.citations.length || removed.entries || removed.charts.length || removed.relatedPolicies.length) {
		console.error(JSON.stringify({ questionPage: id, removed }));
	}
	return id;
}
