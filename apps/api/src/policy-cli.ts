import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { readConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { providerSchema, runNative } from "./features/ai/native.js";
import { promptDirectory } from "./features/ai/prompts.js";
import { auditCards } from "./features/cards/audit.js";
import { generateCards, listCards, prefilter, readCardSettings, reviewCard, screenStories, showCard } from "./features/cards/pipeline.js";
import { cardStatuses, type CardStatus } from "./features/cards/schema.js";
import { cardDirectory, cardFileName, exportCard, importCard } from "./features/cards/transfer.js";
import { publishDailyPages } from "./features/pages/daily.js";
import { analyzeConversation, analyzeFixed, digestFromMessage, followUpFixed, pageFromQuestion, type EvalCase, type FollowUpCase, type Turn } from "./features/pages/pipeline.js";
import { isPolicyId } from "./features/policies/catalog.js";
import { findQuestionCover } from "./features/policies/commons-photo.js";
import { importCover } from "./features/policies/covers.js";
import { generate } from "./features/policies/generate.js";
import { importPhotos, photoStorage } from "./features/policies/photo-covers.js";
import { fingerprint, publish } from "./features/policies/publication.js";
import { seedDemo } from "./features/policies/seed.js";
import { auditQuestions } from "./features/quiz/audit.js";
import { generateQuestions, listQuestions, readQuizSettings, reviewQuestion, selectPolicies, showQuestion } from "./features/quiz/pipeline.js";
import { quizStatuses, type QuizStatus } from "./features/quiz/schema.js";
import { exportQuestion, importQuestion, quizDirectory, quizFileName } from "./features/quiz/transfer.js";
import { auditCards as auditTimelineCards } from "./features/timeline/audit.js";
import * as timeline from "./features/timeline/pipeline.js";
import { cardStatuses as timelineStatuses, type TimelineCardStatus } from "./features/timeline/schema.js";
import { exportCard as exportTimelineCard, importCard as importTimelineCard, timelineDirectory, timelineFileName } from "./features/timeline/transfer.js";

const usage = `Usage:
  policy-cli seed
  policy-cli publish-daily-pages
  policy-cli cover <policy ID> < cover.json
  policy-cli import-photo-covers <directory>
  policy-cli cover-page <analysis ID> "<Commons search>" [search]
      Find and store a distinct photo for a published analysis page.
  policy-cli generate <policy ID> [mock|codex|claude|openai|anthropic] [model]
  policy-cli publish <file.json>
  policy-cli smoke <codex|claude|openai|anthropic> [model]
  policy-cli analyze "<question>" [--answer "<reply>"]... [--json]       analysis only: scores, rule and decision per turn
  policy-cli digest "<message>" [--answer "<reply>"]... [--force] [--json] analysis, then write the answer cards (not saved)
  policy-cli page "<question>" [--answer "<reply>"]... [--force] [--json] analysis, then generate and save the page
  policy-cli pages [--force] < questions.txt                            one question (or {"question","answers"}) per line; JSON lines out
  policy-cli eval-analysis [cases.jsonl]                                 run prompts/eval/analysis.jsonl and compare decisions
  policy-cli eval-follow-up [cases.jsonl]                                run prompts/eval/follow-up.jsonl: answered from the page, or rewritten
  policy-cli cards prefilter [--since YYYY-MM-DD] [--limit N]            人生慘局卡: news stories that pass the keyword prefilter (no model)
  policy-cli cards screen [--since YYYY-MM-DD] [--limit N] [--news ID]...  screen stories with the analysis model (default 10; --news: these stories, no prefilter)
  policy-cli cards generate [--limit N] [--id CARD]...                   write cards for candidates, least-used category first (default 3)
  policy-cli cards audit [--id CARD]... [--limit N]                      independent audit of written cards (crisis-audit.md); default: pending cards not yet audited
  policy-cli cards list [--status S]                                     cards by status: ${cardStatuses.join(" | ")}
  policy-cli cards show <card>                                           the screening, card and check results as JSON
  policy-cli cards approve <card>                                        put a card waiting for review into 本日抽卡
  policy-cli cards reject <card> "<reason>"                              turn a card down
  policy-cli cards export <card>... [--dir D]                            save written cards as files (default apps/api/data/crisis-cards)
  policy-cli cards import [file or folder]                                put card files into this database, IDs matched by name and URL
  policy-cli quiz select [--limit N] [--policy ID]... [--dry-run]         每日一政策: pick policies with enough official evidence (no model; default 10)
  policy-cli quiz generate [--limit N] [--id QUESTION]...                write questions for candidates, least-used category first (default 3)
  policy-cli quiz audit [--id QUESTION]... [--limit N]                   independent audit of written questions (quiz-audit.md); default: pending ones not yet audited
  policy-cli quiz list [--status S]                                      questions by status: ${quizStatuses.join(" | ")}
  policy-cli quiz show <question>                                        the selection, question and check results as JSON
  policy-cli quiz approve <question>                                     put a question waiting for review into 每日一政策
  policy-cli quiz reject <question> "<reason>"                           turn a question down
  policy-cli quiz export <question>... [--dir D]                         save written questions as files (default apps/api/data/quiz)
  policy-cli quiz import [file or folder]                                put question files into this database, IDs matched by name and URL
  policy-cli timeline select [--limit N] [--policy ID]... [--dry-run]     政策時光機: pick remedies whose law has a history (no model; default 3)
  policy-cli timeline generate [--limit N] [--id CARD]...                write cards from the law's history (default 3)
  policy-cli timeline audit [--id CARD]... [--limit N]                   independent audit of written cards (timeline-audit.md)
  policy-cli timeline list [--status S]                                  cards by status: ${timelineStatuses.join(" | ")}
  policy-cli timeline show <card>                                        the selection, card, checks and audit as JSON
  policy-cli timeline approve <card>                                     put a card waiting for review into 政策時光機
  policy-cli timeline reject <card> "<reason>"                           turn a card down
  policy-cli timeline export <card>... [--dir D]                         save written cards as files (default apps/api/data/timeline)
  policy-cli timeline import [file or folder]                            put card files into this database`;

const pageCommands = new Set(["analyze", "digest", "page", "pages", "eval-analysis", "eval-follow-up"]);
const [command, value, mode = "mock", model] = process.argv.slice(2);
if (command && pageCommands.has(command)) {
	process.exitCode = await runPageCommand(command);
} else if (command === "cards") {
	process.exitCode = await runCardCommand();
} else if (command === "quiz") {
	process.exitCode = await runQuizCommand();
} else if (command === "timeline") {
	process.exitCode = await runTimelineCommand();
} else if (command === "smoke") {
	const provider = providerSchema.parse(value);
	const result = (await runNative(provider, 'Reply only with the exact JSON object {"ok":true}. Do not use any tools.', {
		model: process.argv[4],
		schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false }
	})) as { ok?: boolean } | null;
	if (result?.ok !== true) throw new Error("The AI service returned an unexpected smoke-test result");
	console.info({ provider, validResponse: true });
} else {
	const config = readConfig();
	const db = createPool(config);
	try {
		if (command === "seed") {
			console.info(await seedDemo(db));
		} else if (command === "publish-daily-pages") {
			console.info(await publishDailyPages(db));
		} else if (command === "cover" && value && isPolicyId(value)) {
			console.info(await importCover(db, value, process.stdin));
		} else if (command === "import-photo-covers" && value) {
			const storage = await photoStorage(config);
			if (!storage) throw new Error("COVER_S3_ENDPOINT is required");
			try {
				console.info(await importPhotos(db, storage, value));
			} finally {
				storage.destroy();
			}
		} else if (command === "cover-page" && value && /^[1-9]\d{0,17}$/.test(value) && process.argv[4]) {
			const storage = await photoStorage(config);
			if (!storage) throw new Error("COVER_S3_ENDPOINT is required");
			try {
				const { rows } = await db.query<{ title: string; category: string; live: boolean }>(
					"SELECT title, category, coalesce(content_json #>> '{cover,src}', '') LIKE '/api/photo-covers/commons-%' AS live FROM question_page WHERE id=$1",
					[value]
				);
				const page = rows[0];
				if (!page) throw new Error("Analysis page was not found");
				if (page.live) {
					console.info(JSON.stringify({ id: value, status: "existing" }));
				} else {
					const cover = await findQuestionCover(db, storage, { ...page, queries: process.argv.slice(4, 7), exactTitles: true });
					if (cover) {
						await db.query(
							`UPDATE question_page SET content_json=jsonb_set(jsonb_set(content_json,'{cover}',$2::jsonb),'{policy,cover}',$2::jsonb)
							WHERE id=$1 AND coalesce(content_json #>> '{cover,src}', '') NOT LIKE '/api/photo-covers/commons-%'`,
							[value, JSON.stringify(cover)]
						);
					}
					console.info(JSON.stringify({ id: value, status: cover ? "stored" : "no_match", source: cover?.creditUrl }));
				}
			} finally {
				storage.destroy();
			}
		} else if (command === "generate" && value) {
			console.info(await generate(db, value, mode === "mock" ? mode : providerSchema.parse(mode), model));
		} else if (command === "publish" && value) {
			const { policyId, page } = JSON.parse(await readFile(value, "utf8")) as { policyId?: string; page?: unknown };
			if (typeof policyId !== "string" || !isPolicyId(policyId)) throw new Error("Expected a valid policyId in the input file");
			console.info({ policyId, written: await publish(db, policyId, page, { hash: fingerprint(page), model: "manual" }) });
		} else {
			throw new Error(usage);
		}
	} finally {
		await db.end();
	}
}

/** The question-page commands: the same pipeline as the web chat, using the models chosen on the admin page. */
async function runPageCommand(name: string): Promise<number> {
	const { values, positionals } = parseArgs({
		args: process.argv.slice(3),
		allowPositionals: true,
		options: { answer: { type: "string", multiple: true }, force: { type: "boolean" }, json: { type: "boolean" } }
	});
	const config = readConfig();
	const db = createPool(config);
	const storage = name === "page" || name === "pages" ? await photoStorage(config) : undefined;
	const progress = (event: { message?: string; percent?: number }) => event.message && console.error(`… ${event.percent ?? ""}% ${event.message}`);
	try {
		if (name === "eval-analysis") return await evaluate(db, positionals[0] ?? join(promptDirectory, "eval", "analysis.jsonl"));
		if (name === "eval-follow-up") return await evaluateFollowUps(db, positionals[0] ?? join(promptDirectory, "eval", "follow-up.jsonl"));
		if (name === "pages") {
			let failed = 0;
			for await (const line of createInterface({ input: process.stdin })) {
				if (!line.trim()) continue;
				const input = line.trim().startsWith("{") ? (JSON.parse(line) as { question: string; answers?: string[] }) : { question: line.trim() };
				try {
					const outcome = await pageFromQuestion(db, input.question, { answers: input.answers, force: values.force, photoStorage: storage });
					const { turns, ...rest } = outcome;
					console.info(JSON.stringify({ question: input.question, ...rest, rules: turns.map(turn => turn.result.scope?.rule) }));
				} catch (error) {
					failed++;
					console.info(JSON.stringify({ question: input.question, state: "error", error: String(error) }));
				}
			}
			return failed ? 1 : 0;
		}
		const question = positionals.join(" ").trim();
		if (!question) throw new Error(usage);
		const options = { answers: values.answer, force: values.force, report: progress };
		if (name === "analyze") {
			const turns = await analyzeConversation(db, question, options);
			if (values.json) console.info(JSON.stringify(turns, null, 2));
			else turns.forEach(printTurn);
			return 0;
		}
		if (name === "digest") {
			const started = performance.now();
			const { turns, digest } = await digestFromMessage(db, question, options);
			if (values.json) {
				console.info(JSON.stringify({ turns, digest }, null, 2));
			} else {
				turns.forEach(printTurn);
				for (const [index, card] of (digest?.cards ?? []).entries()) console.info(`\n【${index + 1}】${card.title}\n  ${card.text}\n  來源 ${card.sourceIds.join(", ")}`);
				if (digest?.note) console.info(`\n${digest.note}`);
				console.info(digest ? `\n共 ${((performance.now() - started) / 1000).toFixed(1)} 秒` : '\n還沒有明確的主題：加上 --answer "<選項>" 再執行。');
			}
			return digest ? 0 : 2;
		}
		const outcome = await pageFromQuestion(db, question, { ...options, photoStorage: storage });
		if (values.json) {
			console.info(JSON.stringify(outcome, null, 2));
		} else {
			outcome.turns.forEach(printTurn);
			if (outcome.state === "created" || outcome.state === "existing") console.info(`\n${outcome.state === "created" ? "已生成" : "已有頁面"}：${outcome.pageId}  ${outcome.url}`);
			else if (outcome.state === "clarify") console.info('\n仍需回答追問：加上 --answer "<選項>" 再執行，或用 --force 直接生成。');
			else console.info("\n找不到相關政策，沒有生成頁面。");
		}
		return outcome.state === "clarify" ? 2 : 0;
	} finally {
		storage?.destroy();
		await db.end();
	}
}

/** The 人生慘局卡 commands (features/cards/pipeline.ts), using the models chosen on the admin page. */
async function runCardCommand(): Promise<number> {
	const { values, positionals } = parseArgs({
		args: process.argv.slice(3),
		allowPositionals: true,
		options: {
			since: { type: "string" },
			limit: { type: "string" },
			status: { type: "string" },
			id: { type: "string", multiple: true },
			news: { type: "string", multiple: true },
			dir: { type: "string" }
		}
	});
	const [name, card, ...rest] = positionals;
	const limit = (fallback: number) => {
		const value = values.limit === undefined ? fallback : Number(values.limit);
		if (!Number.isInteger(value) || value < 1) throw new Error("--limit must be a positive integer");
		return value;
	};
	if (values.since !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(values.since)) throw new Error("--since must be YYYY-MM-DD");
	if (values.status !== undefined && !cardStatuses.includes(values.status as CardStatus)) throw new Error(`--status must be one of ${cardStatuses.join(", ")}`);
	const cardId = (value: string | undefined) => {
		const id = value?.replace(/^card-/, "");
		if (!id || !/^[1-9]\d{0,18}$/.test(id)) throw new Error(usage);
		return id;
	};
	const db = createPool(readConfig());
	const report = (message: string) => console.error(message);
	try {
		if (name === "prefilter") {
			const stories = await prefilter(db, await readCardSettings(), { since: values.since, limit: limit(200) });
			for (const story of stories) console.info(`${story.date} [${story.section}] ${story.title}  ${story.url}`);
			console.info(`\n${stories.length} 則通過粗篩`);
		} else if (name === "screen") {
			if (values.news?.some(id => !/^\d{1,12}$/.test(id))) throw new Error("--news takes a news ID, such as 1955461");
			const results = await screenStories(db, { since: values.since, limit: limit(values.news?.length ?? 10), newsIds: values.news, report });
			const count = (status: string) => results.filter(result => result.status === status).length;
			console.info(`\n候選 ${count("candidate")}，不適合 ${count("screened_out")}，失敗 ${count("error")}`);
			return count("error") ? 1 : 0;
		} else if (name === "generate") {
			const ids = values.id?.map(cardId);
			const results = await generateCards(db, { limit: limit(ids?.length ?? 3), ids, report });
			for (const result of results) for (const issue of result.issues ?? []) console.info(`  卡片 ${result.id}：${issue}`);
			const count = (status: string) => results.filter(result => result.status === status).length;
			console.info(`\n待審核 ${count("pending_review")}，退回 ${count("rejected")}，失敗 ${count("error")}`);
			return count("error") ? 1 : 0;
		} else if (name === "audit") {
			const ids = values.id?.map(cardId);
			const results = await auditCards(db, { ids, limit: limit(ids?.length ?? 10), report });
			const count = (status: string) => results.filter(result => result.status === status).length;
			console.info(
				`\napproved ${count("approved")}，revision_required ${count("revision_required")}，pending_review ${count("pending_review")}，rejected ${count("rejected")}，失敗 ${count("error")}`
			);
			if (count("revision_required")) console.info("退回修正的卡片：pnpm policy cards generate --id <card> 會帶入查核意見重寫，再執行 cards audit --id <card>。");
			return count("error") ? 1 : 0;
		} else if (name === "list") {
			for (const row of await listCards(db, values.status as CardStatus | undefined)) {
				const note = row.issues.length ? `｜${row.issues.join("；")}` : row.reason ? `｜${row.reason}` : "";
				const audit = row.auditStatus ? ` [查核 ${row.auditStatus}]` : "";
				console.info(`card-${row.id} ${row.status}${audit} ${row.lifeDomain ?? ""}/${row.crisisType ?? ""} ${row.title || row.news}${note}`);
			}
		} else if (name === "show") {
			const found = await showCard(db, cardId(card));
			if (!found) throw new Error("No such card");
			console.info(JSON.stringify(found, null, 2));
		} else if (name === "approve") {
			if (!(await reviewCard(db, cardId(card), { approve: true }))) throw new Error("Only a card waiting for review with audit verdict approved or pending_review can be approved");
			console.info("已核准，會出現在本日抽卡");
		} else if (name === "export") {
			const ids = [card, ...rest].filter(Boolean).map(cardId);
			if (!ids.length) throw new Error(usage);
			const directory = values.dir ?? cardDirectory;
			await mkdir(directory, { recursive: true });
			for (const id of ids) {
				const file = await exportCard(db, id);
				const path = join(directory, cardFileName(file));
				await writeFile(path, JSON.stringify(file, null, "\t") + "\n");
				console.info(`card-${id} → ${path}`);
			}
		} else if (name === "import") {
			const target = card ?? cardDirectory;
			const files = target.endsWith(".json") ? [target] : (await readdir(target)).filter(file => file.endsWith(".json")).map(file => join(target, file));
			let refused = 0;
			for (const file of files) {
				const result = await importCard(db, JSON.parse(await readFile(file, "utf8")), file);
				if (result.missing) {
					refused++;
					console.info(`✗ ${file}：資料庫缺少 ${result.missing.join("、")}`);
				} else console.info(`✓ ${file} → card-${result.id}${result.created ? "（新增）" : "（更新）"}`);
			}
			return refused ? 1 : 0;
		} else if (name === "reject") {
			const reason = rest.join(" ").trim();
			if (!reason) throw new Error('Give a reason: cards reject <card> "<reason>"');
			if (!(await reviewCard(db, cardId(card), { approve: false, reason }))) throw new Error("Only a written card can be turned down");
			console.info("已退回");
		} else {
			throw new Error(usage);
		}
		return 0;
	} finally {
		await db.end();
	}
}

/** The 每日一政策 commands (features/quiz/pipeline.ts), using the generation model chosen on the admin page. */
async function runQuizCommand(): Promise<number> {
	const { values, positionals } = parseArgs({
		args: process.argv.slice(3),
		allowPositionals: true,
		options: {
			limit: { type: "string" },
			status: { type: "string" },
			id: { type: "string", multiple: true },
			policy: { type: "string", multiple: true },
			"dry-run": { type: "boolean" },
			dir: { type: "string" }
		}
	});
	const [name, question, ...rest] = positionals;
	const limit = (fallback: number) => {
		const value = values.limit === undefined ? fallback : Number(values.limit);
		if (!Number.isInteger(value) || value < 1) throw new Error("--limit must be a positive integer");
		return value;
	};
	if (values.status !== undefined && !quizStatuses.includes(values.status as QuizStatus)) throw new Error(`--status must be one of ${quizStatuses.join(", ")}`);
	if (values.policy?.some(id => !isPolicyId(id))) throw new Error("--policy takes a numeric policy ID");
	const questionId = (value: string | undefined) => {
		const id = value?.replace(/^quiz-/, "");
		if (!id || !/^[1-9]\d{0,18}$/.test(id)) throw new Error(usage);
		return id;
	};
	const db = createPool(readConfig());
	const report = (message: string) => console.error(message);
	try {
		if (name === "select") {
			const picked = await selectPolicies(db, await readQuizSettings(), { limit: limit(values.policy?.length ?? 10), policyIds: values.policy, dryRun: values["dry-run"] });
			for (const item of picked) {
				const evidence = `官方文件 ${item.own} 份 ${item.ownChars} 字、法規 ${item.laws}${item.remedy ? "、救濟管道" : ""}`;
				console.info(`${item.policyId} [${item.domains[0] ?? "未分類"}/${item.typeHint}] ${item.name}（${evidence}）`);
			}
			console.info(`\n${values["dry-run"] ? "可選" : "已選入候選"} ${picked.length} 項政策`);
		} else if (name === "generate") {
			const ids = values.id?.map(questionId);
			const results = await generateQuestions(db, { limit: limit(ids?.length ?? 3), ids, report });
			for (const result of results) for (const issue of result.issues ?? []) console.info(`  題目 ${result.id}：${issue}`);
			const count = (status: string) => results.filter(result => result.status === status).length;
			console.info(`\n待審核 ${count("pending_review")}，退回 ${count("rejected")}，失敗 ${count("error")}`);
			return count("error") ? 1 : 0;
		} else if (name === "audit") {
			const ids = values.id?.map(questionId);
			const results = await auditQuestions(db, { ids, limit: limit(ids?.length ?? 10), report });
			const count = (status: string) => results.filter(result => result.status === status).length;
			console.info(
				`\napproved ${count("approved")}，revision_required ${count("revision_required")}，pending_review ${count("pending_review")}，rejected ${count("rejected")}，失敗 ${count("error")}`
			);
			if (count("revision_required")) console.info("退回修正的題目：pnpm policy quiz generate --id <question> 會帶入查核意見重寫，再執行 quiz audit --id <question>。");
			return count("error") ? 1 : 0;
		} else if (name === "list") {
			for (const row of await listQuestions(db, values.status as QuizStatus | undefined)) {
				const note = row.issues.length ? `｜${row.issues.join("；")}` : row.reason ? `｜${row.reason}` : "";
				const category = row.lifeDomain ? ` ${row.lifeDomain}/${row.questionType}/${row.policyStatus}` : "";
				const audit = row.auditStatus ? ` [查核 ${row.auditStatus}]` : "";
				console.info(`quiz-${row.id} ${row.status}${audit}${category} ${row.policy}${row.scenario ? `：${row.scenario}` : ""}${note}`);
			}
		} else if (name === "show") {
			const found = await showQuestion(db, questionId(question));
			if (!found) throw new Error("No such question");
			console.info(JSON.stringify(found, null, 2));
		} else if (name === "approve") {
			if (!(await reviewQuestion(db, questionId(question), { approve: true }))) throw new Error("Only a question waiting for review with audit verdict approved or pending_review can be approved");
			console.info("已核准，會出現在每日一政策");
		} else if (name === "reject") {
			const reason = rest.join(" ").trim();
			if (!reason) throw new Error('Give a reason: quiz reject <question> "<reason>"');
			if (!(await reviewQuestion(db, questionId(question), { approve: false, reason }))) throw new Error("Only a written question can be turned down");
			console.info("已退回");
		} else if (name === "export") {
			const ids = [question, ...rest].filter(Boolean).map(questionId);
			if (!ids.length) throw new Error(usage);
			const directory = values.dir ?? quizDirectory;
			await mkdir(directory, { recursive: true });
			for (const id of ids) {
				const file = await exportQuestion(db, id);
				const path = join(directory, quizFileName(file));
				await writeFile(path, JSON.stringify(file, null, "\t") + "\n");
				console.info(`quiz-${id} → ${path}`);
			}
		} else if (name === "import") {
			const target = question ?? quizDirectory;
			const files = target.endsWith(".json") ? [target] : (await readdir(target)).filter(file => file.endsWith(".json")).map(file => join(target, file));
			let refused = 0;
			for (const file of files) {
				const result = await importQuestion(db, JSON.parse(await readFile(file, "utf8")), file);
				if (result.missing) {
					refused++;
					console.info(`✗ ${file}：資料庫缺少 ${result.missing.join("、")}`);
				} else console.info(`✓ ${file} → quiz-${result.id}${result.created ? "（新增）" : "（更新）"}`);
			}
			return refused ? 1 : 0;
		} else {
			throw new Error(usage);
		}
		return 0;
	} finally {
		await db.end();
	}
}

function printTurn({ said, result }: Turn) {
	const scope = result.scope;
	console.info(`\n你：${said}`);
	if (scope) {
		const d = scope.dimensions;
		console.info(`  決定：${result.state}（規則 ${scope.rule}）`);
		console.info(`  範圍分數 ${scope.score} ｜ 負載 ${scope.loadRatio} ｜ 意圖信心 ${scope.intentConfidence} ｜ 覆蓋 ${scope.coverage} ｜ 追問效用 ${scope.questionUtility}`);
		console.info(`  維度 廣度${d.breadth} 不明確${d.ambiguity} 管轄${d.jurisdiction} 對象${d.audience} 機制${d.mechanism} 時間${d.time}`);
		if (scope.clusters.length) console.info(`  政策群集 ${scope.clusters.map(cluster => `${cluster.name}(${cluster.cost})`).join("、")}`);
	} else {
		console.info(`  決定：${result.state}（關鍵字搜尋，未經模型）`);
	}
	if (result.question) console.info(`  追問：${result.question.prompt}  [${result.question.choices.map(choice => choice.label).join(" / ")}]`);
	if (result.plan) console.info(`  計畫：${result.plan.title}（${result.plan.intent}）｜${result.plan.question}｜政策 ${result.plan.policyIds.join(", ")}`);
	if (result.state === "results") console.info(`  既有頁面：${result.policies.map(policy => `${policy.title} (${policy.id})`).join("、")}`);
}

async function evaluate(db: ReturnType<typeof createPool>, file: string) {
	const cases = (await readFile(file, "utf8"))
		.split("\n")
		.filter(line => line.trim())
		.map(line => JSON.parse(line) as EvalCase);
	let passed = 0;
	for (const item of cases) {
		try {
			const result = await analyzeFixed(db, item.conversation);
			const intent = result.plan?.intent;
			const ok = item.expect.includes(result.state) && (!item.intent || item.intent === intent);
			if (ok) passed++;
			const scope = result.scope;
			console.info(
				`${ok ? "✓" : "✗"} ${item.name}：預期 ${item.expect.join("/")}${item.intent ? ` (${item.intent})` : ""}，得到 ${result.state}${intent ? ` (${intent})` : ""}` +
					(scope ? `｜規則 ${scope.rule}｜分數 ${scope.score}｜信心 ${scope.intentConfidence}｜負載 ${scope.loadRatio}｜追問效用 ${scope.questionUtility}` : "｜未經模型")
			);
		} catch (error) {
			console.info(`✗ ${item.name}：${String(error)}`);
		}
	}
	console.info(`\n${passed}/${cases.length} 符合預期`);
	return passed === cases.length ? 0 : 1;
}

async function evaluateFollowUps(db: ReturnType<typeof createPool>, file: string) {
	const cases = (await readFile(file, "utf8"))
		.split("\n")
		.filter(line => line.trim())
		.map(line => JSON.parse(line) as FollowUpCase);
	let passed = 0;
	for (const item of cases) {
		try {
			const result = await followUpFixed(db, item);
			const got = "answer" in result ? "answer" : "new";
			const ok = got === item.expect && ("answer" in result || !item.mentions || result.standalone.includes(item.mentions));
			if (ok) passed++;
			console.info(`${ok ? "✓" : "✗"} ${item.name}：預期 ${item.expect}，得到 ${got}`);
			if ("answer" in result) for (const paragraph of result.answer.paragraphs) console.info(`    ${paragraph.text}  [${paragraph.sections.map(section => section.label).join("、")}]`);
			else console.info(`    ${result.standalone}`);
		} catch (error) {
			console.info(`✗ ${item.name}：${String(error)}`);
		}
	}
	console.info(`\n${passed}/${cases.length} 符合預期`);
	return passed === cases.length ? 0 : 1;
}

/** The 政策時光機 commands (features/timeline/pipeline.ts), using the generation model chosen on the admin page. */
async function runTimelineCommand(): Promise<number> {
	const { values, positionals } = parseArgs({
		args: process.argv.slice(3),
		allowPositionals: true,
		options: {
			limit: { type: "string" },
			status: { type: "string" },
			id: { type: "string", multiple: true },
			policy: { type: "string", multiple: true },
			"dry-run": { type: "boolean" },
			dir: { type: "string" }
		}
	});
	const [name, card, ...rest] = positionals;
	const limit = (fallback: number) => {
		const value = values.limit === undefined ? fallback : Number(values.limit);
		if (!Number.isInteger(value) || value < 1) throw new Error("--limit must be a positive integer");
		return value;
	};
	if (values.status !== undefined && !timelineStatuses.includes(values.status as TimelineCardStatus)) throw new Error(`--status must be one of ${timelineStatuses.join(", ")}`);
	if (values.policy?.some(id => !isPolicyId(id))) throw new Error("--policy takes a numeric policy ID");
	const cardId = (value: string | undefined) => {
		const id = value?.replace(/^timeline-/, "");
		if (!id || !/^[1-9]\d{0,18}$/.test(id)) throw new Error(usage);
		return id;
	};
	const db = createPool(readConfig());
	const report = (message: string) => console.error(message);
	const count = (results: { status: string }[], status: string) => results.filter(result => result.status === status).length;
	try {
		if (name === "select") {
			const picked = await timeline.selectPolicies(db, { limit: limit(values.policy?.length ?? 3), policyIds: values.policy, dryRun: values["dry-run"] });
			for (const item of picked) console.info(`${item.policyId} ${item.name}（${item.law}）`);
			console.info(`\n${values["dry-run"] ? "可選" : "已選入候選"} ${picked.length} 項`);
		} else if (name === "generate") {
			const ids = values.id?.map(cardId);
			const results = await timeline.generateCards(db, { limit: limit(ids?.length ?? 3), ids, report });
			for (const result of results) for (const issue of result.issues ?? []) console.info(`  卡片 ${result.id}：${issue}`);
			console.info(`\n待審核 ${count(results, "pending_review")}，退回 ${count(results, "rejected")}，失敗 ${count(results, "error")}`);
			return count(results, "error") ? 1 : 0;
		} else if (name === "audit") {
			const ids = values.id?.map(cardId);
			const results = await auditTimelineCards(db, { ids, limit: limit(ids?.length ?? 10), report });
			console.info(
				`\napproved ${count(results, "approved")}，revision_required ${count(results, "revision_required")}，pending_review ${count(results, "pending_review")}，rejected ${count(results, "rejected")}，失敗 ${count(results, "error")}`
			);
			return count(results, "error") ? 1 : 0;
		} else if (name === "list") {
			for (const row of await timeline.listCards(db, values.status as TimelineCardStatus | undefined)) {
				const note = row.issues.length ? `｜${row.issues.join("；")}` : row.reason ? `｜${row.reason}` : "";
				const audit = row.auditStatus ? ` [查核 ${row.auditStatus}]` : "";
				console.info(`timeline-${row.id} ${row.status}${audit} ${row.policy}（${row.law}）${row.title ? `：${row.title}` : ""}${note}`);
			}
		} else if (name === "show") {
			const found = await timeline.showCard(db, cardId(card));
			if (!found) throw new Error("No such card");
			console.info(JSON.stringify(found, null, 2));
		} else if (name === "approve") {
			if (!(await timeline.reviewCard(db, cardId(card), { approve: true }))) throw new Error("Only a card waiting for review with audit verdict approved or pending_review can be approved");
			console.info("已核准，會出現在政策時光機");
		} else if (name === "reject") {
			const reason = rest.join(" ").trim();
			if (!reason) throw new Error('Give a reason: timeline reject <card> "<reason>"');
			if (!(await timeline.reviewCard(db, cardId(card), { approve: false, reason }))) throw new Error("Only a written card can be turned down");
			console.info("已退回");
		} else if (name === "export") {
			const ids = [card, ...rest].filter(Boolean).map(cardId);
			if (!ids.length) throw new Error(usage);
			const directory = values.dir ?? timelineDirectory;
			await mkdir(directory, { recursive: true });
			for (const id of ids) {
				const file = await exportTimelineCard(db, id);
				const path = join(directory, timelineFileName(file));
				await writeFile(path, JSON.stringify(file, null, "\t") + "\n");
				console.info(`timeline-${id} → ${path}`);
			}
		} else if (name === "import") {
			const target = card ?? timelineDirectory;
			const files = target.endsWith(".json") ? [target] : (await readdir(target)).filter(file => file.endsWith(".json")).map(file => join(target, file));
			let refused = 0;
			for (const file of files) {
				const result = await importTimelineCard(db, JSON.parse(await readFile(file, "utf8")), file);
				if (result.missing) {
					refused++;
					console.info(`✗ ${file}：資料庫缺少 ${result.missing.join("、")}`);
				} else console.info(`✓ ${file} → timeline-${result.id}${result.created ? "（新增）" : "（更新）"}`);
			}
			return refused ? 1 : 0;
		} else {
			throw new Error(usage);
		}
		return 0;
	} finally {
		await db.end();
	}
}
