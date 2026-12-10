import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ApiModels } from "../../validation.js";

type ProviderStatus = ApiModels["ProviderStatus"];
const maxAge = 15 * 60 * 1000;
const tokenPattern = /sk-ant-oat\d{2}-[A-Za-z0-9_-]{40,}/;
const linkPattern = /https:\/\/(?:claude\.ai|claude\.com|console\.anthropic\.com)\/oauth\/authorize\?[^\s\x07\x1b"'<>]+/;

/** Where the admin's Claude token is kept: CLAUDE_CONFIG_DIR, which the server must set to use this login. */
function tokenFile() {
	const directory = process.env.CLAUDE_CONFIG_DIR;
	return directory ? join(directory, "everyday-policy-oauth-token") : undefined;
}

/** The long-lived token from the admin panel's Claude login, if one is saved. */
export async function claudeToken() {
	const file = tokenFile();
	if (!file) return;
	const token = (await readFile(file, "utf8").catch(() => "")).trim();
	return tokenPattern.test(token) ? token : undefined;
}

/**
 * `claude setup-token` in a pseudo-terminal (it needs one), driven by the admin page: it prints a sign-in link,
 * the admin signs in and pastes back the code the page shows, and the CLI prints a one-year token, which is kept
 * owner-only in CLAUDE_CONFIG_DIR. `script` provides the terminal, so no native module is needed.
 */
export class ClaudeLogin {
	private active?: { owner: string; child: ChildProcess; output: string; url?: string; submitted: boolean; timer: ReturnType<typeof setTimeout> };
	private failed = false;

	async status(owner: string): Promise<ProviderStatus> {
		const file = tokenFile();
		if (!file) return { provider: "claude", state: "unavailable" };
		if (this.active) {
			const mine = this.active.owner === owner;
			return { provider: "claude", state: "authorizing", ...(mine && this.active.url ? { verificationUrl: this.active.url, needsCode: !this.active.submitted } : {}) };
		}
		if (await claudeToken()) return { provider: "claude", state: "connected" };
		return { provider: "claude", state: this.failed ? "failed" : "ready" };
	}

	start(owner: string) {
		const file = tokenFile();
		if (this.active || !file) return false;
		this.failed = false;
		const shell = "stty cols 1000 rows 50; exec claude setup-token";
		// util-linux `script` (the Docker image) accepts piped stdin; macOS `script` does not, so development there uses Python's pty.
		const [command, args] = process.platform === "darwin" ? ["python3", ["-c", "import pty,sys; pty.spawn(['sh', '-c', sys.argv[1]])", shell]] : ["script", ["-q", "-e", "-c", shell, "/dev/null"]];
		const child = spawn(command, args, {
			cwd: process.env.CLAUDE_CONFIG_DIR,
			env: { PATH: process.env.PATH, HOME: process.env.CLAUDE_CONFIG_DIR, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, TERM: "xterm-256color", LANG: "C.UTF-8" },
			stdio: ["pipe", "pipe", "pipe"]
		});
		const active = { owner, child, output: "", submitted: false, url: undefined as string | undefined, timer: setTimeout(() => child.kill("SIGTERM"), maxAge) };
		this.active = active;
		active.timer.unref();
		child.stdin.on("error", () => {});
		const receive = (buffer: Buffer) => {
			if (this.active !== active) return;
			active.output = (active.output + buffer.toString("utf8")).slice(-20_000);
			active.url ??= linkPattern.exec(active.output)?.[0];
			const token = tokenPattern.exec(stripVTControlCharacters(active.output))?.[0];
			if (token) void this.save(active, token);
		};
		child.stdout.on("data", receive);
		child.stderr.on("data", receive);
		const finish = () => {
			clearTimeout(active.timer);
			if (this.active !== active) return;
			this.active = undefined;
			this.failed = true;
		};
		child.once("error", finish);
		child.once("close", finish);
		return true;
	}

	/** Pass the code from the sign-in page to the waiting CLI. */
	submit(owner: string, code: string) {
		const active = this.active;
		if (!active || active.owner !== owner || active.submitted || !active.url) return false;
		active.submitted = true;
		active.child.stdin?.write(code.trim() + "\r");
		return true;
	}

	private async save(active: NonNullable<ClaudeLogin["active"]>, token: string) {
		const file = tokenFile();
		if (!file || this.active !== active) return;
		this.active = undefined;
		clearTimeout(active.timer);
		await mkdir(process.env.CLAUDE_CONFIG_DIR!, { recursive: true, mode: 0o700 });
		await writeFile(file, token + "\n", { mode: 0o600 });
		this.failed = false;
		active.child.kill("SIGTERM");
	}

	async signOut() {
		this.stop();
		const file = tokenFile();
		if (file) await rm(file, { force: true });
	}

	stop(owner?: string) {
		const active = this.active;
		if (active && (!owner || active.owner === owner)) active.child.kill("SIGTERM");
	}
}
