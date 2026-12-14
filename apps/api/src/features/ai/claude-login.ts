import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ApiModels } from "../../validation.js";

type ProviderStatus = ApiModels["ProviderStatus"];
const maxAge = 15 * 60 * 1000;
const exchangeTimeout = 45_000;
const completeCode = /^[A-Za-z0-9._~%+/=-]+#[A-Za-z0-9._~%+/=-]+$/;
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
export function isClaudeAuthorizationCode(code: string) {
	return completeCode.test(code.trim());
}

export class ClaudeLogin {
	private active?: {
		owner: string;
		child: ChildProcess;
		output: string;
		url?: string;
		submitted: boolean;
		timer: ReturnType<typeof setTimeout>;
		saving?: boolean;
	};
	private error?: string;
	private saving?: Promise<void>;

	async status(owner: string): Promise<ProviderStatus> {
		const file = tokenFile();
		if (!file) return { provider: "claude", state: "unavailable" };
		if (this.active) {
			const mine = this.active.owner === owner;
			return { provider: "claude", state: "authorizing", ...(mine && this.active.url ? { verificationUrl: this.active.url, needsCode: !this.active.submitted } : {}) };
		}
		if (await claudeToken()) return { provider: "claude", state: "connected" };
		return this.error ? { provider: "claude", state: "failed", message: this.error } : { provider: "claude", state: "ready" };
	}

	start(owner: string) {
		const file = tokenFile();
		if (this.active || !file) return false;
		this.error = undefined;
		const shell = "stty cols 1000 rows 50; exec claude setup-token";
		// util-linux `script` (the Docker image) accepts piped stdin; macOS `script` does not, so development there uses Python's pty.
		const [command, args] = process.platform === "darwin" ? ["python3", ["-c", "import pty,sys; pty.spawn(['sh', '-c', sys.argv[1]])", shell]] : ["script", ["-q", "-e", "-c", shell, "/dev/null"]];
		const child = spawn(command, args, {
			cwd: process.env.CLAUDE_CONFIG_DIR,
			env: { PATH: process.env.PATH, HOME: process.env.CLAUDE_CONFIG_DIR, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, TERM: "xterm-256color", LANG: "C.UTF-8" },
			stdio: ["pipe", "pipe", "pipe"]
		});
		const active: NonNullable<ClaudeLogin["active"]> = {
			owner,
			child,
			output: "",
			submitted: false,
			timer: setTimeout(() => this.fail(active, "授權連結已逾時，請重新開始登入。"), maxAge)
		};
		this.active = active;
		active.timer.unref();
		child.stdin.on("error", () => this.fail(active, "無法把授權碼送給 Claude，請重新登入。"));
		const receive = (buffer: Buffer) => {
			if (this.active !== active || active.saving) return;
			active.output = (active.output + buffer.toString("utf8")).slice(-20_000);
			const output = stripVTControlCharacters(active.output);
			active.url ??= linkPattern.exec(output)?.[0];
			const token = /sk-ant-oat\d{2}-[A-Za-z0-9_-]{40,}(?=[^A-Za-z0-9_-])/.exec(output)?.[0];
			if (active.submitted && token) {
				active.saving = true;
				this.saving = this.save(active, token);
				return;
			}
			if (!active.submitted) return;
			const compact = output.toLowerCase().replace(/\s+/g, "");
			if (compact.includes("includingthe#inthemiddle") || compact.includes("doesn’tlooklikethefullcode") || compact.includes("doesn'tlooklikethefullcode")) {
				this.fail(active, "Claude 沒有收到完整授權碼。請重新登入，並複製包含 # 的完整字串。");
			} else if (/oautherror|invalid_grant|invalidstate|failedtoexchangecode|authorizationcodeexpired/.test(compact)) {
				this.fail(active, "Claude 拒絕了這次授權。請重新登入，並使用新授權頁顯示的完整授權碼。");
			}
		};
		child.stdout.on("data", receive);
		child.stderr.on("data", receive);
		const finish = () => {
			if (!active.saving) this.fail(active, "Claude 已結束授權流程，請重新登入。");
		};
		child.once("error", finish);
		child.once("close", finish);
		return true;
	}

	/** Pass the code and Enter separately so the terminal UI handles each input. */
	submit(owner: string, code: string) {
		const active = this.active;
		if (!active || active.owner !== owner || active.submitted || !active.url || !isClaudeAuthorizationCode(code)) return false;
		active.submitted = true;
		active.output = "";
		clearTimeout(active.timer);
		active.timer = setTimeout(() => this.fail(active, "Claude 未在時間內完成授權。請重新登入並貼上新授權碼。"), exchangeTimeout);
		active.timer.unref();
		active.child.stdin?.write(code.trim(), error => {
			if (error) this.fail(active, "無法把授權碼送給 Claude，請重新登入。");
			else {
				setTimeout(() => {
					if (this.active === active) active.child.stdin?.write("\r");
				}, 100).unref();
			}
		});
		return true;
	}

	private fail(active: NonNullable<ClaudeLogin["active"]>, message: string) {
		if (this.active !== active) return;
		clearTimeout(active.timer);
		this.active = undefined;
		this.error = message;
		active.child.kill("SIGTERM");
	}

	private async save(active: NonNullable<ClaudeLogin["active"]>, token: string) {
		const file = tokenFile();
		if (!file || this.active !== active) return;
		clearTimeout(active.timer);
		const temporary = file + "." + randomUUID();
		try {
			await mkdir(process.env.CLAUDE_CONFIG_DIR!, { recursive: true, mode: 0o700 });
			await writeFile(temporary, token + "\n", { mode: 0o600, flag: "wx" });
			if (this.active !== active) return;
			await rename(temporary, file);
			if (this.active !== active) return;
			this.active = undefined;
			this.error = undefined;
			active.child.kill("SIGTERM");
		} catch {
			this.fail(active, "Claude 的登入憑證無法儲存，請確認伺服器設定。");
		} finally {
			await rm(temporary, { force: true }).catch(() => {});
			this.saving = undefined;
		}
	}

	async signOut() {
		this.stop();
		await this.saving;
		const file = tokenFile();
		if (file) await rm(file, { force: true });
	}

	stop(owner?: string) {
		const active = this.active;
		if (active && (!owner || active.owner === owner)) {
			this.active = undefined;
			clearTimeout(active.timer);
			active.child.kill("SIGTERM");
		}
	}
}
