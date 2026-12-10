import { execFile, spawn, type ChildProcess } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import type { ApiModels } from "../../validation.js";

type ProviderStatus = ApiModels["ProviderStatus"];
const loginUrl = "https://auth.openai.com/codex/device";
const command = "codex";
const args = ["-c", 'cli_auth_credentials_store="file"'];
const maxAge = 15 * 60 * 1000;

type ActiveLogin = {
	owner: string;
	child: ChildProcess;
	output: string;
	code?: string;
	timer: ReturnType<typeof setTimeout>;
};

export function extractDeviceCode(output: string) {
	const text = stripVTControlCharacters(output);
	if (!text.includes(loginUrl)) return;
	return /(?:one-time code|enter this code|enter code)(?:\s*\([^\r\n]*\))?\s*:?\s*([A-Z0-9]{3,6}(?:-[A-Z0-9]{3,6}){1,2})(?=\s)/i.exec(text)?.[1];
}

export class CodexLogin {
	private active?: ActiveLogin;
	private failed = false;

	constructor(private home: string | undefined) {}

	private get environment() {
		return { PATH: process.env.PATH, HOME: this.home, CODEX_HOME: this.home, LANG: "C.UTF-8" };
	}

	async status(owner: string): Promise<ProviderStatus> {
		if (!this.home) return { provider: "codex", state: "unavailable" };
		if (this.active) {
			const code = this.active.owner === owner ? this.active.code : undefined;
			return { provider: "codex", state: "authorizing", ...(code ? { verificationUrl: loginUrl, userCode: code } : {}) };
		}
		return new Promise(resolve => {
			execFile(command, [...args, "login", "status"], { env: this.environment, cwd: this.home, timeout: 5000 }, (error, stdout, stderr) => {
				if (error?.code === "ENOENT" || error?.code === "EACCES") {
					resolve({ provider: "codex", state: "unavailable" });
					return;
				}
				const connected = !error && /Logged in using ChatGPT/i.test(stdout + stderr);
				resolve({ provider: "codex", state: connected ? "connected" : this.failed ? "failed" : "ready" });
			});
		});
	}

	start(owner: string) {
		if (this.active || !this.home) return false;

		this.failed = false;
		const child = spawn(command, [...args, "login", "--device-auth"], {
			env: this.environment,
			cwd: this.home,
			stdio: ["ignore", "pipe", "pipe"]
		});
		const active: ActiveLogin = {
			owner,
			child,
			output: "",
			timer: setTimeout(() => child.kill("SIGTERM"), maxAge)
		};
		this.active = active;
		active.timer.unref();
		const receive = (buffer: Buffer) => {
			if (this.active !== active || active.code) return;
			active.output = (active.output + buffer.toString("utf8")).slice(-5000);
			active.code = extractDeviceCode(active.output);
			if (active.code) active.output = "";
		};
		child.stdout.on("data", receive);
		child.stderr.on("data", receive);
		const finish = (ok: boolean) => {
			clearTimeout(active.timer);
			if (this.active !== active) return;
			this.active = undefined;
			this.failed = !ok;
		};
		child.once("error", () => finish(false));
		child.once("close", code => finish(code === 0));
		return true;
	}

	/** Remove the saved ChatGPT login. */
	signOut() {
		this.stop();
		if (!this.home) return Promise.resolve();
		return new Promise<void>(resolve => {
			execFile(command, [...args, "logout"], { env: this.environment, cwd: this.home, timeout: 5000 }, () => resolve());
		});
	}

	stop(owner?: string) {
		const active = this.active;
		if (active && (!owner || active.owner === owner)) active.child.kill("SIGTERM");
	}
}
