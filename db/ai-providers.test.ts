import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { apiModels } from "../apps/api/src/features/ai/api-client.js";
import { removeApiKey, saveApiKey } from "../apps/api/src/features/ai/api-keys.js";
import { nativeEnvironment, runNative } from "../apps/api/src/features/ai/native.js";
import { choiceFor, readSettings } from "../apps/api/src/features/ai/settings.js";
import { anthropicOutputSchema } from "../apps/api/src/features/ai/structured-output.js";
import { cardWordsFile, checkedPictureFile } from "../apps/api/src/features/pages/card-tools.js";
import { generatedPageSchema, jsonSchema, scopeSchema } from "../apps/api/src/features/pages/schema.js";

const request = vi.fn<typeof fetch>();
const body = (i: number) => JSON.parse(String(request.mock.calls[i]![1]!.body));
const image = { contentType: "image/png", base64: "YQ==" } as const;
const schema = { type: "object", properties: { value: { type: "string" }, note: { type: "string" } }, required: ["value"], additionalProperties: false };
const db = { query: vi.fn(async () => ({ rows: [] })) } as unknown as Pool;

let home: string;
beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "ep-model-home-"));
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	expect(homedir()).toBe(home);
	await saveApiKey("openai", "mock-openai-key");
	await saveApiKey("anthropic", "mock-anthropic-key");
	vi.stubEnv("EMBED_URL", "");
	vi.stubGlobal("fetch", request.mockReset());
});

afterEach(async () => {
	await rm(home, { recursive: true, force: true });
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

test("adding API keys does not change CLI defaults or pass either key to the CLIs", async () => {
	vi.stubEnv("DEFAULT_AI_PROVIDER", undefined);
	expect((await readSettings(db)).map(row => row.provider)).toEqual(["claude", "claude"]);
	for (const id of ["codex", "claude"] as const) {
		const env = await nativeEnvironment(id);
		expect(env).not.toHaveProperty("OPENAI_API_KEY");
		expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
	}
	const saved = {
		query: async () => ({
			rows: [
				{ task: "analysis", provider: "anthropic", model: null },
				{ task: "generation", provider: "openai", model: null }
			]
		})
	} as unknown as Pool;
	expect(await choiceFor(saved, "analysis")).toMatchObject({ provider: "anthropic", model: "claude-haiku-5-5" });
	expect(await choiceFor(saved, "generation")).toMatchObject({ provider: "openai", model: "gpt-5.4-mini" });
	expect(request).not.toHaveBeenCalled();
});

test("model menus use the provider's catalog, without running prompts or offering incompatible endpoints", async () => {
	request.mockResolvedValueOnce(Response.json({ data: ["gpt-5.4-mini", "gpt-4.1", "gpt-image-1", "gpt-4o-audio-preview", "text-embedding-3-small"].map(id => ({ id })) }));
	const models = await apiModels("openai");
	expect(models.map(model => model.id)).toEqual(["gpt-5.4-mini", "gpt-4.1"]);
	expect(models[0]?.isDefault).toBe(true);
	expect(models[1]?.efforts).toEqual([]);
	request.mockResolvedValueOnce(
		Response.json({
			data: [
				{ id: "claude-haiku-5-5", display_name: "Haiku", capabilities: { effort: { supported: true, low: { supported: true }, max: { supported: false } } } },
				{ id: "claude-other", capabilities: { structured_outputs: { supported: false } } }
			]
		})
	);
	expect(await apiModels("anthropic")).toEqual([{ id: "claude-haiku-5-5", name: "Haiku", isDefault: true, efforts: ["low"] }]);
	expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "GET"]);
});

test("OpenAI Responses replays reasoning and policy tool results and restores optional JSON fields", async () => {
	const onEvent = vi.fn();
	const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "opaque", summary: [] };
	const tool = { type: "function_call", call_id: "call_1", name: "search_statistics", arguments: '{"query":"人口"}' };
	request.mockResolvedValueOnce(Response.json({ status: "completed", output: [reasoning, tool] }));
	request.mockResolvedValueOnce(Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: '{"value":"ok","note":null}' }] }] }));
	expect(await runNative("openai", "test", { tools: db, schema, effort: "low", onEvent, image })).toEqual({ value: "ok" });
	expect(request.mock.calls[0]![0]).toBe("https://api.openai.com/v1/responses");
	const headers = new Headers(request.mock.calls[0]![1]?.headers);
	expect(headers.get("authorization")).toBe("Bearer mock-openai-key");
	expect(headers.has("x-api-key")).toBe(false);
	expect(body(0)).toMatchObject({ store: false, reasoning: { effort: "low" }, text: { format: { type: "json_schema", strict: true, schema: { required: ["value", "note"] } } } });
	expect(body(0).input[0].content[1].image_url).toBe("data:image/png;base64,YQ==");
	expect(body(0).tools.map((t: { name: string }) => t.name)).not.toContain("check_card");
	expect(body(1).input.slice(1)).toEqual([reasoning, tool, { type: "function_call_output", call_id: "call_1", output: "[]" }]);
	expect(onEvent.mock.calls).toEqual([[{ kind: "tool", name: "search_statistics" }], [{ kind: "writing" }]]);
});

test("Anthropic Messages returns one tool result per call and preserves images and effort", async () => {
	const calls = ["1", "2"].map(id => ({ type: "tool_use", id, name: "search_statistics", input: { query: "人口" } }));
	request.mockResolvedValueOnce(Response.json({ stop_reason: "tool_use", content: calls }));
	request.mockResolvedValueOnce(Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: '{"value":"ok"}' }] }));
	expect(await runNative("anthropic", "test", { tools: db, schema, effort: "low", image })).toEqual({ value: "ok" });
	expect(request.mock.calls[0]![0]).toBe("https://api.anthropic.com/v1/messages");
	const headers = new Headers(request.mock.calls[0]![1]?.headers);
	expect(headers.get("x-api-key")).toBe("mock-anthropic-key");
	expect(headers.has("authorization")).toBe(false);
	expect(body(0).output_config).toMatchObject({ effort: "low", format: { type: "json_schema", schema } });
	expect(body(0).messages[0].content[1]).toMatchObject({ type: "image", source: { type: "base64", media_type: "image/png", data: "YQ==" } });
	expect(body(1).messages.slice(1)).toEqual([
		{ role: "assistant", content: calls },
		{ role: "user", content: calls.map(({ id }) => ({ type: "tool_result", tool_use_id: id, content: "[]", is_error: false })) }
	]);
});

test("Claude schemas keep bounds in descriptions without changing the server's original rules", () => {
	const raw = jsonSchema(scopeSchema);
	const wire = anthropicOutputSchema(raw);
	expect(wire.properties?.reply).toEqual({ type: "string", description: "maxLength: 150" });
	expect(wire.properties?.intentConfidence).not.toHaveProperty("minimum");
	expect(wire.properties?.clusters?.items?.properties?.cost?.description).toContain("maximum: 3");
	expect(wire.properties?.clusters).not.toHaveProperty("maxItems");
	expect(raw).toEqual(jsonSchema(scopeSchema));
	expect(anthropicOutputSchema(jsonSchema(generatedPageSchema)).properties?.summary?.minItems).toBe(1);
});

test("card checks run in the current drawing directory and have no policy tools", async () => {
	const toolDir = await mkdtemp(join(tmpdir(), "ep-card-provider-"));
	try {
		await writeFile(cardWordsFile(toolDir), "{}");
		request.mockResolvedValueOnce(Response.json({ stop_reason: "tool_use", content: [{ type: "tool_use", id: "check", name: "check_card", input: { picture: "malformed" } }] }));
		request.mockResolvedValueOnce(Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: '{"layoutId":"L1"}' }] }));
		await runNative("anthropic", "test", { tools: "cards", toolDir });
		expect(body(0).tools.map((tool: { name: string }) => tool.name)).toEqual(["search_icons", "check_card"]);
		expect(JSON.parse(body(1).messages[2].content[0].content)).toMatchObject({ layoutId: "L1", ok: false });
		expect(JSON.parse(await readFile(checkedPictureFile(toolDir, "L1"), "utf8"))).toMatchObject({ picture: "malformed" });
	} finally {
		await rm(toolDir, { recursive: true, force: true });
	}
});

test("unexpected tool calls are rejected without another request", async () => {
	request.mockResolvedValueOnce(Response.json({ stop_reason: "tool_use", content: [{ type: "tool_use", id: "not-allowed", name: "check_card", input: {} }] }));
	await expect(runNative("anthropic", "test", { tools: db })).rejects.toMatchObject({ reason: "policy_tools_not_authorized" });
	expect(request).toHaveBeenCalledTimes(1);
});

test("missing credentials, cancellation and API errors never fall back or echo provider details", async () => {
	await removeApiKey("openai");
	vi.stubEnv("OPENAI_API_KEY", "ignored-legacy-key");
	await expect(runNative("openai", "test")).rejects.toMatchObject({ reason: "api_key" });
	await expect(runNative("anthropic", "test", { signal: AbortSignal.abort() })).rejects.toThrow("Cancelled");
	expect(request).not.toHaveBeenCalled();
	for (const [status, reason] of [
		[401, "api_key"],
		[403, "api_key"],
		[429, "rate_limit"],
		[500, "api_unavailable"]
	] as const) {
		request.mockResolvedValueOnce(new Response("mock-anthropic-key", { status }));
		const error = await runNative("anthropic", "test").catch(error => error);
		expect(error).toMatchObject({ reason });
		expect(String(error)).not.toContain("mock-anthropic-key");
	}
	expect(request).toHaveBeenCalledTimes(4);
});

test("the API deadline covers the entire request and rejects incomplete answers", async () => {
	request.mockImplementationOnce(
		(_url, init) =>
			new Promise<Response>((_resolve, reject) => {
				init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
			})
	);
	await expect(runNative("openai", "test", { timeoutMs: 20 })).rejects.toMatchObject({ reason: "timeout" });
	request.mockResolvedValueOnce(Response.json({ stop_reason: "max_tokens", content: [{ type: "text", text: "{}" }] }));
	await expect(runNative("anthropic", "test")).rejects.toMatchObject({ reason: "api_unavailable" });
});

test.each(["openai", "anthropic"] as const)("%s drawing can search installed icons without policy tools", async provider => {
	const args = { keyword: "心理健康", limit: 2 };
	if (provider === "openai") {
		request.mockResolvedValueOnce(Response.json({ status: "completed", output: [{ type: "function_call", name: "search_icons", call_id: "find", arguments: JSON.stringify(args) }] }));
		request.mockResolvedValueOnce(Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "{}" }] }] }));
	} else {
		request.mockResolvedValueOnce(Response.json({ stop_reason: "tool_use", content: [{ type: "tool_use", id: "find", name: "search_icons", input: args }] }));
		request.mockResolvedValueOnce(Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "{}" }] }));
	}
	await runNative(provider, "test", { tools: "cards", toolDir: home });
	expect(body(0).tools.map((tool: { name: string }) => tool.name)).toEqual(["search_icons", "check_card"]);
	const result = JSON.parse(provider === "openai" ? body(1).input.at(-1).output : body(1).messages[2].content[0].content);
	expect(result.icons[0].name).toBe("brain");
	expect(result.icons).toHaveLength(2);
});
