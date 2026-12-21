import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { ApiModels } from "../../validation.js";
import { nativeEnvironment, signedIn } from "./native.js";
import { effortSchema, modelSchema, type CliProvider } from "./providers.js";

const codexList = z.object({
	id: z.literal(2),
	result: z.object({
		data: z.array(
			z.object({
				model: modelSchema,
				displayName: z.string(),
				isDefault: z.boolean(),
				hidden: z.boolean().optional(),
				supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string() }))
			})
		)
	})
});
const claudeList = z.object({
	type: z.literal("control_response"),
	response: z.object({
		request_id: z.literal("models"),
		subtype: z.literal("success"),
		response: z.object({ models: z.array(z.object({ value: modelSchema, displayName: z.string(), supportedEffortLevels: z.array(z.string()).optional() })) })
	})
});
type Model = ApiModels["AiModelOption"];

function efforts(values: string[]) {
	return [
		...new Set(
			values.flatMap(value => {
				const parsed = effortSchema.safeParse(value);
				return parsed.success ? [parsed.data] : [];
			})
		)
	];
}

export function modelOption(models: Model[], requested?: string) {
	return requested ? models.find(item => item.id === requested) : models.find(item => item.isDefault);
}

/** Query only the native model picker. Neither protocol submits a prompt. */
export async function nativeModels(provider: CliProvider): Promise<Model[]> {
	const cwd = await mkdtemp(join(tmpdir(), "everyday-policy-catalog-"));
	try {
		const env = await nativeEnvironment(provider);
		if (!(await signedIn(provider, cwd, env))) throw new Error("Provider is disconnected");
		const codex = provider === "codex";
		const args = codex
			? ["-c", 'cli_auth_credentials_store="file"', "app-server"]
			: ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence"];
		const child = spawn(provider, args, { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
		const lines = createInterface({ input: child.stdout });
		const send = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");
		return await new Promise<Model[]>((resolve, reject) => {
			const stop = () => {
				clearTimeout(timer);
				lines.close();
				child.kill();
			};
			const fail = () => {
				stop();
				reject(new Error("The provider did not return its model catalog"));
			};
			const finish = (models: Model[]) => {
				if (!models.length) return fail();
				stop();
				resolve(models);
			};
			const timer = setTimeout(fail, 12_000);
			child.on("error", fail);
			child.on("close", fail);
			child.stdin.on("error", fail);
			lines.on("line", line => {
				let event: unknown;
				try {
					event = JSON.parse(line);
				} catch {
					return;
				}
				if (codex) {
					if ((event as { id?: number } | null)?.id === 1) {
						send({ method: "initialized" });
						send({ id: 2, method: "model/list", params: { limit: 100, includeHidden: false } });
					}
					const result = codexList.safeParse(event);
					if (result.success)
						finish(
							result.data.result.data
								.filter(item => !item.hidden)
								.map(item => ({
									id: item.model,
									name: item.displayName,
									isDefault: item.isDefault,
									efforts: efforts(item.supportedReasoningEfforts.map(value => value.reasoningEffort))
								}))
						);
				} else {
					const result = claudeList.safeParse(event);
					if (result.success)
						finish(
							result.data.response.response.models.map(item => ({
								id: item.value,
								name: item.displayName,
								isDefault: item.value === "default",
								efforts: efforts(item.supportedEffortLevels ?? [])
							}))
						);
				}
			});
			if (codex) send({ id: 1, method: "initialize", params: { clientInfo: { name: "everyday-policy", version: "1" }, capabilities: { experimentalApi: true } } });
			else send({ type: "control_request", request_id: "models", request: { subtype: "initialize" } });
		});
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}
