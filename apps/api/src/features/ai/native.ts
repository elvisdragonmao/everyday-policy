import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

export const providerSchema = z.enum(["codex", "claude"]);
export type NativeProvider = z.infer<typeof providerSchema>;

const execute = promisify(execFile);
const claudeLogin = z.object({ loggedIn: z.literal(true), authMethod: z.literal("claude.ai"), apiProvider: z.literal("firstParty") });
const claudeOutput = z.object({ is_error: z.literal(false), result: z.string() });

export async function runNative(provider: NativeProvider, prompt: string): Promise<unknown> {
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
			const output = provider === "claude" ? claudeOutput.parse(JSON.parse(stdout)).result : stdout;
			return JSON.parse(output.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1"));
		} catch {
			throw new Error(`${executable} did not return valid JSON with the current login`);
		}
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}
