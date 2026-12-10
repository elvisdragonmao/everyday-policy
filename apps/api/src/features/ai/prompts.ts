/**
 * The prompts and tuning numbers live as plain files in apps/api/prompts (see its README.md), so the
 * team can find and edit them without reading code. They are read on every call: an edit takes effect on
 * the next request, with no restart. Each rendered prompt carries a short content hash, stored with what
 * it produced, so a result can be traced back to the exact prompt.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { z } from "zod";

/** apps/api/prompts, from both src/features/ai and dist/features/ai. */
export const promptDirectory = fileURLToPath(new URL("../../../prompts/", import.meta.url));

export type Prompt = { text: string; version: string };

/** A prompt file with its {{name}} placeholders filled. An unknown or unused placeholder is an error. */
export async function readPrompt(file: string, values: Record<string, string> = {}): Promise<Prompt> {
	const template = await readFile(join(promptDirectory, file), "utf8");
	const used = new Set<string>();
	const text = template
		.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
			if (!(name in values)) throw new Error(`prompts/${file}: no value for {{${name}}}`);
			used.add(name);
			return values[name]!;
		})
		.trim();
	const unused = Object.keys(values).filter(name => !used.has(name));
	if (unused.length) throw new Error(`prompts/${file}: missing placeholder ${unused.map(name => `{{${name}}}`).join(", ")}`);
	return { text, version: file.replace(/\.\w+$/, "") + "@" + createHash("sha256").update(text).digest("hex").slice(0, 10) };
}

/** A JSON file from the prompts directory, checked against its schema. */
export async function readPromptJson<T>(file: string, schema: z.ZodType<T>): Promise<T> {
	const value: unknown = JSON.parse(await readFile(join(promptDirectory, file), "utf8"));
	const parsed = schema.safeParse(value);
	if (!parsed.success) throw new Error(`prompts/${file}: ${parsed.error.issues.map(issue => `${issue.path.join(".")} ${issue.message}`).join("; ")}`);
	return parsed.data;
}

/**
 * With AI_TRACE_DIR set, one JSON file per step: the full prompt, the raw model answer and what the
 * server decided from it. For tuning; prompts contain users' questions, so leave it off in production.
 */
export async function writeTrace(step: string, record: object) {
	const directory = process.env.AI_TRACE_DIR;
	if (!directory) return;
	await mkdir(directory, { recursive: true });
	const at = new Date().toISOString();
	const file = join(directory, `${at.replace(/[:.]/g, "-")}-${step}.json`);
	await writeFile(file, JSON.stringify({ step, at, ...record }, null, "\t") + "\n", { mode: 0o600 });
}
