import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

export const providerSchema = z.enum(["codex", "claude"]);
export type NativeProvider = z.infer<typeof providerSchema>;
/** A model name or alias for the native CLI, e.g. "sonnet" for claude or "gpt-5.5" for codex. */
export const modelSchema = z.string().regex(/^[\w.:-]{1,64}$/);

const execute = promisify(execFile);
const claudeLogin = z.object({ loggedIn: z.literal(true), authMethod: z.literal("claude.ai"), apiProvider: z.literal("firstParty") });
const claudeOutput = z.object({
	is_error: z.literal(false),
	result: z.string(),
	total_cost_usd: z.number().optional(),
	duration_ms: z.number().optional(),
	usage: z.record(z.string(), z.unknown()).optional()
});

export async function runNative(provider: NativeProvider, prompt: string, model?: string): Promise<unknown> {
	if (model !== undefined) modelSchema.parse(model);
	const cwd = await mkdtemp(join(tmpdir(), "everyday-policy-model-"));
	const env = {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		USER: process.env.USER,
		USERPROFILE: process.env.USERPROFILE,
		CODEX_HOME: process.env.CODEX_HOME,
		CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
		LANG: "C.UTF-8"
	};
	const executable = provider === "codex" ? "codex" : "claude";
	const statusArgs = provider === "codex" ? ["login", "status"] : ["auth", "status", "--json"];
	try {
		let signedIn = false;
		try {
			const status = await execute(executable, statusArgs, { cwd, env, timeout: 8000 });
			signedIn = provider === "codex" ? /Logged in using ChatGPT/i.test(status.stdout + status.stderr) : claudeLogin.safeParse(JSON.parse(status.stdout)).success;
		} catch {
			// The CLI also exits nonzero when it has no active login.
		}
		if (!signedIn) throw new Error(provider === "codex" ? "Sign in with ChatGPT using codex login" : "Sign in to Claude using claude auth login");

		const args =
			provider === "codex"
				? [
						...(model ? ["-c", `model="${model}"`] : []),
						"-a",
						"never",
						"-c",
						'web_search="disabled"',
						"--disable",
						"shell_tool",
						"--disable",
						"unified_exec",
						"--disable",
						"computer_use",
						"--disable",
						"plugins",
						"exec",
						"--ignore-user-config",
						"--ephemeral",
						"--skip-git-repo-check",
						"--sandbox",
						"read-only",
						"-"
					]
				: [
						...(model ? ["--model", model] : []),
						"--print",
						"--output-format",
						"json",
						"--tools",
						"",
						"--strict-mcp-config",
						"--mcp-config",
						'{"mcpServers":{}}',
						"--setting-sources",
						"",
						"--disable-slash-commands",
						"--no-session-persistence"
					];
		try {
			const run = execute(executable, args, { cwd, env, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
			run.child.stdin?.on("error", () => {}).end(prompt);
			const { stdout } = await run;
			let output = stdout;
			if (provider === "claude") {
				const reply = claudeOutput.parse(JSON.parse(stdout));
				const { input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens } = (reply.usage ?? {}) as Record<string, number | undefined>;
				const input = (input_tokens ?? 0) + (cache_creation_input_tokens ?? 0) + (cache_read_input_tokens ?? 0);
				console.error(JSON.stringify({ native: "claude", model: model ?? "default", inputTokens: input, outputTokens: output_tokens, costUsd: reply.total_cost_usd, ms: reply.duration_ms }));
				output = reply.result;
			}
			return JSON.parse(output.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1"));
		} catch {
			throw new Error(`${executable} did not return valid JSON with the current login`);
		}
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}
