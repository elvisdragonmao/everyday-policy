import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { readConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { providerSchema, runNative } from "./features/ai/native.js";
import { promptDirectory } from "./features/ai/prompts.js";
import { analyzeConversation, analyzeFixed, pageFromQuestion, type EvalCase, type Turn } from "./features/pages/pipeline.js";
import { isPolicyId } from "./features/policies/catalog.js";
import { importCover } from "./features/policies/covers.js";
import { generate } from "./features/policies/generate.js";
import { fingerprint, publish } from "./features/policies/publication.js";
import { seedDemo } from "./features/policies/seed.js";

const usage = `Usage:
  policy-cli seed
  policy-cli cover <policy ID> < cover.json
  policy-cli generate <policy ID> [mock|codex|claude] [model]
  policy-cli publish <file.json>
  policy-cli smoke <codex|claude>
  policy-cli analyze "<question>" [--answer "<reply>"]... [--json]       analysis only: scores, rule and decision per turn
  policy-cli page "<question>" [--answer "<reply>"]... [--force] [--json] analysis, then generate and save the page
  policy-cli pages [--force] < questions.txt                            one question (or {"question","answers"}) per line; JSON lines out
  policy-cli eval-analysis [cases.jsonl]                                 run prompts/eval/analysis.jsonl and compare decisions`;

const pageCommands = new Set(["analyze", "page", "pages", "eval-analysis"]);
const [command, value, mode = "mock", model] = process.argv.slice(2);
if (command && pageCommands.has(command)) {
	process.exitCode = await runPageCommand(command);
} else if (command === "smoke") {
	const provider = providerSchema.parse(value);
	const result = (await runNative(provider, 'Reply only with the exact JSON object {"ok":true}. Do not use any tools.')) as { ok?: boolean } | null;
	if (result?.ok !== true) throw new Error("The native CLI returned an unexpected smoke-test result");
	console.info({ provider, validResponse: true });
} else {
	const db = createPool(readConfig());
	try {
		if (command === "seed") {
			console.info(await seedDemo(db));
		} else if (command === "cover" && value && isPolicyId(value)) {
			console.info(await importCover(db, value, process.stdin));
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
	const db = createPool(readConfig());
	const progress = (event: { message?: string; percent?: number }) => event.message && console.error(`… ${event.percent ?? ""}% ${event.message}`);
	try {
		if (name === "eval-analysis") return await evaluate(db, positionals[0] ?? join(promptDirectory, "eval", "analysis.jsonl"));
		if (name === "pages") {
			let failed = 0;
			for await (const line of createInterface({ input: process.stdin })) {
				if (!line.trim()) continue;
				const input = line.trim().startsWith("{") ? (JSON.parse(line) as { question: string; answers?: string[] }) : { question: line.trim() };
				try {
					const outcome = await pageFromQuestion(db, input.question, { answers: input.answers, force: values.force });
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
		const outcome = await pageFromQuestion(db, question, options);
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
