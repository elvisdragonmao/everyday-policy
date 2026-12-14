import type { Pool } from "pg";
import type { ApiModels } from "../../validation.js";
import type { NativeProvider } from "./native.js";

export type AiTask = ApiModels["AiTaskSetting"]["task"];
export type AiChoice = { provider: NativeProvider; model?: string; effort?: ApiModels["ThinkingEffort"] };
export const aiTasks: AiTask[] = ["analysis", "generation"];

/** Used until the admin picks: analysis must answer in seconds, generation should write well. */
const defaults: Record<NativeProvider, Record<AiTask, string | undefined>> = {
	claude: { analysis: "haiku", generation: "sonnet" },
	codex: { analysis: undefined, generation: undefined }
};

export async function readSettings(db: Pool): Promise<ApiModels["AiTaskSetting"][]> {
	const { rows } = await db.query<{ task: AiTask; provider: NativeProvider; model: string | null; effort: ApiModels["ThinkingEffort"] | null }>(
		"SELECT task, provider, model, effort FROM ai_setting ORDER BY task"
	);
	const saved = new Map(rows.map(row => [row.task, row]));
	return aiTasks.map(task => {
		const row = saved.get(task);
		const provider = row?.provider ?? (process.env.DEFAULT_AI_PROVIDER === "codex" ? "codex" : "claude");
		const model = row ? (row.model ?? undefined) : defaults[provider][task];
		return { task, provider, ...(model ? { model } : {}), ...(row?.effort ? { effort: row.effort } : {}) };
	});
}

export async function writeSettings(db: Pool, settings: ApiModels["AiTaskSetting"][]) {
	await db.query(
		`INSERT INTO ai_setting (task, provider, model, effort)
		SELECT task, provider, model, effort FROM jsonb_to_recordset($1::jsonb) AS rows(task text, provider text, model text, effort text)
		ON CONFLICT (task) DO UPDATE SET provider=EXCLUDED.provider, model=EXCLUDED.model, effort=EXCLUDED.effort, updated_at=now()`,
		[JSON.stringify(settings)]
	);
	return readSettings(db);
}

export async function choiceFor(db: Pool, task: AiTask): Promise<AiChoice> {
	const setting = (await readSettings(db)).find(item => item.task === task)!;
	return { provider: setting.provider, model: setting.model, effort: setting.effort };
}
