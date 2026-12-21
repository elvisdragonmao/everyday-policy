import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { appendFile, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { NativeRunError } from "./features/ai/providers.js";

export const revision = (() => {
	try {
		return readFileSync(new URL("./revision", import.meta.url), "utf8").trim();
	} catch {
		return "local";
	}
})();

// Exception messages may contain full prompts, credentials, SQL, CLI arguments or model output.
// Recognize causes, never splice raw messages or arbitrary exception properties into the log.
const known: [RegExp, string, string, string][] = [
	[/chrome_crashpad_handler: --database is required/, "chromium", "chromium_crashpad", "Chromium Crashpad 無法建立資料庫，請檢查設定目錄寫入權限"],
	[/browserType\.launch|Executable doesn't exist/, "chromium", "chromium_launch_failed", "Chromium 無法啟動，請檢查執行檔及目錄權限"],
	[/Target page, context or browser has been closed|Renderer probe card failed/, "chromium", "renderer_unavailable", "瀏覽器已關閉或測試圖卡無法通過排版檢查"],
	[/did not return valid JSON/, "model", "invalid_json", "模型沒有回傳可解析的 JSON"],
	[/layout ID check_card never gave/, "cards", "invalid_layout_id", "模型回傳的排版編號未通過 check_card"],
	[/output does not match|failed PolicyPage validation/, "validation", "invalid_schema", "生成結果與資料格式不符"],
	[/No summary point cites/, "citations", "missing_citations", "摘要沒有可查證的引用"],
	[/no concrete topic|requires a concrete policy/, "validation", "missing_topic", "缺少具體政策主題"],
	[/plain card cannot be built/, "cards", "plain_card_invalid", "簡易圖卡無法建立"],
	[/timeout|timed out/i, "runtime", "timeout", "操作逾時"]
];

const systemCodes: Record<string, string> = {
	EACCES: "權限不足",
	EPERM: "系統拒絕操作",
	ENOSPC: "磁碟空間不足",
	ENOENT: "找不到檔案",
	ECONNREFUSED: "連線遭拒",
	ECONNRESET: "連線中斷",
	ETIMEDOUT: "連線逾時",
	ENOTFOUND: "主機名稱無法解析"
};
export function diagnose(error: unknown) {
	const err = error instanceof Error ? error : new Error();
	const code = (err as NodeJS.ErrnoException).code;
	const type =
		["Error", "TypeError", "SyntaxError", "RangeError", "ZodError", "NativeRunError", "TargetClosedError2", "TargetClosedError", "DatabaseError", "TimeoutError", "AbortError"].find(
			name => name === err.constructor?.name
		) ?? "Error";
	// Retain only locations in this project's source tree. Stack headers and function names can contain input.
	const stack = (err.stack ?? "")
		.split("\n")
		.filter(line => /^\s+at /.test(line))
		.flatMap(line => {
			const match = line.match(/\/(?:dist|src)\/((?:features\/[a-z-]+\/|db\/)?[a-z-]+\.[jt]s:\d+:\d+)\)?$/);
			return match ? [match[1]] : [];
		})
		.slice(0, 8);
	let [, component, cause, message] = known.find(([pattern]) => pattern.test(err.message)) ?? [];
	if (err instanceof NativeRunError) {
		component = err.provider;
		cause = err.reason;
		message = {
			not_signed_in: "模型服務尚未登入",
			api_key: "模型授權失效",
			rate_limit: "模型額度或速率已達上限",
			timeout: "模型回應逾時",
			api_unavailable: "模型 API 無法完成請求",
			policy_tools_not_authorized: "政策工具未取得授權",
			schema_rejected: "模型拒絕輸出格式"
		}[err.reason];
	} else if (code && Object.hasOwn(systemCodes, code)) {
		component = "system";
		cause = code;
		message = systemCodes[code];
	} else if (code && /^[0-9A-Z]{5}$/.test(code) && "severity" in err) {
		component = "postgres";
		cause = code;
		message = "PostgreSQL 查詢失敗，SQLSTATE " + code;
	} else if (!cause && type === "ZodError") {
		component = "validation";
		cause = "invalid_schema";
		message = "資料格式驗證失敗";
	}
	return { component: component ?? "api", cause: cause ?? "unexpected_error", message: message ?? "未分類的 " + type + "，請依程式位置排查", exception: type, stack };
}

export type Detail = {
	stage?: string;
	code?: string;
	task?: string;
	outcome?: string;
	duration_ms?: number;
	attempt?: number;
	count?: number;
	model?: string;
	provider?: string;
	tool?: string;
	input_tokens?: number;
	output_tokens?: number;
	cost_usd?: number;
	status?: number;
	job_id?: string;
};
export type Severity = "info" | "warn" | "error";
export type LogEvent = Detail &
	Partial<ReturnType<typeof diagnose>> & {
		event: string;
		level: Severity;
		route?: string;
		method?: string;
		request_id?: string;
		error_id?: string;
	};
export type Context = { write: (row: LogEvent) => void; route: string; method: string; request_id: string; job_id?: string; stage?: string; task?: string };
export const context = new AsyncLocalStorage<Context>();
export function progress(stage: string) {
	const store = context.getStore();
	if (store && stage !== store.stage) {
		store.stage = stage;
		record("progress", "info", { stage });
	}
}
export function record(event: string, level: Severity, detail: Detail = {}, error?: unknown) {
	const current = context.getStore();
	if (!current) return;
	const { write, ...ids } = current;
	write({ ...ids, event, level, ...detail, ...(error === undefined ? {} : diagnose(error)), ...(level === "error" ? { error_id: current.request_id } : {}) });
}

// A dedicated, bounded spool for Alloy. It never sees Docker's raw application logs.
export function eventWriter(directory: string, onFailure: () => void) {
	let pending = Promise.resolve();
	let queued = 0;
	let lastDay = "";
	return {
		write(row: LogEvent) {
			if (queued >= 1000) {
				onFailure();
				return;
			}
			const time = new Date().toISOString();
			const day = time.slice(0, 10);
			const payload = JSON.stringify({ time, revision, ...row }) + "\n";
			queued++;
			pending = pending
				.then(async () => {
					await appendFile(join(directory, day + ".jsonl"), payload, { mode: 0o600 });
					if (day === lastDay) return;
					const cutoff = new Date(Date.parse(time) - 2 * 86400000).toISOString().slice(0, 10);
					for (const name of await readdir(directory)) if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) && name.slice(0, 10) < cutoff) await unlink(join(directory, name));
					lastDay = day;
				})
				.catch(onFailure)
				.finally(() => {
					queued--;
				});
		},
		flush: () => pending
	};
}

/** One execution per unit of work, regardless of the number of HTTP readers. */
export async function observeTask<T>(task: "analysis" | "digests" | "pages", signal: AbortSignal, work: () => Promise<T>): Promise<T> {
	const started = performance.now();
	const store = context.getStore();
	if (store) {
		store.task = task;
		store.stage = task === "analysis" ? "scope" : "policies";
		if (task !== "analysis") store.job_id = store.request_id;
	}
	record("task_started", "info", { task });
	const elapsed = () => Math.round(performance.now() - started);
	try {
		const value = await work();
		const cancelled = signal.aborted;
		const conflict = !cancelled && value === undefined;
		record("task_finished", conflict ? "warn" : "info", {
			task,
			outcome: cancelled ? "cancelled" : conflict ? "conflict" : "success",
			duration_ms: elapsed(),
			...(conflict ? { code: "conversation_changed" } : {})
		});
		return value;
	} catch (error) {
		record("task_finished", signal.aborted ? "info" : "error", { task, outcome: signal.aborted ? "cancelled" : "error", duration_ms: elapsed() }, signal.aborted ? undefined : error);
		throw error;
	}
}
