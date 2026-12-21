/**
 * MCP server (stdio, newline-delimited JSON-RPC) that gives the page-generation model read-only search over
 * the policy database. The native CLI starts it per run (see features/ai/native.ts); it reads its database
 * settings from the owner-only env file passed with --env-file.
 */
import { createInterface } from "node:readline";

import { readConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { toolDefinitions } from "./features/pages/tools.js";

type Request = { jsonrpc: "2.0"; id?: number | string; method: string; params?: Record<string, unknown> };

/** Card-drawing runs get search_icons and check_card, which needs a browser; other runs never load it. */
const cards = process.env.POLICY_TOOLSET === "cards" ? await import("./features/pages/card-tools.js") : undefined;
const db = cards ? undefined : createPool(readConfig());
type Tool = { name: string; description: string; inputSchema: object; run: (input: Record<string, unknown>) => unknown };
const tools: readonly Tool[] = cards
	? cards.cardToolDefinitions(process.env.POLICY_TOOL_DIR).map(tool => ({ ...tool, run: input => tool.run(undefined, input) }))
	: toolDefinitions.map(tool => ({ ...tool, run: input => tool.run(db!, input) }));
const maxResultChars = 30_000;

function send(message: object) {
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
}

async function handle(request: Request) {
	switch (request.method) {
		case "initialize":
			return {
				protocolVersion: typeof request.params?.protocolVersion === "string" ? request.params.protocolVersion : "2025-06-18",
				capabilities: { tools: {} },
				serverInfo: { name: "everyday-policy", version: "1.0.0" }
			};
		case "ping":
			return {};
		case "tools/list":
			return { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
		case "tools/call": {
			const tool = tools.find(item => item.name === request.params?.name);
			if (!tool) return { isError: true, content: [{ type: "text", text: `Unknown tool ${String(request.params?.name)}` }] };
			try {
				const result = await tool.run((request.params?.arguments ?? {}) as Record<string, unknown>);
				let text = JSON.stringify(result);
				if (text.length > maxResultChars) text = text.slice(0, maxResultChars) + "…(truncated: ask for fewer results)";
				return { content: [{ type: "text", text }] };
			} catch (error) {
				return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
			}
		}
		default:
			throw Object.assign(new Error(`Method not found: ${request.method}`), { code: -32601 });
	}
}

const pending = new Set<Promise<void>>();
const lines = createInterface({ input: process.stdin });
lines.on("line", line => {
	let request: Request;
	try {
		request = JSON.parse(line) as Request;
	} catch {
		send({ id: null, error: { code: -32700, message: "Parse error" } });
		return;
	}
	if (request.id === undefined) return; // A notification, such as notifications/initialized.
	const work = handle(request).then(
		result => send({ id: request.id, result }),
		(error: Error & { code?: number }) => send({ id: request.id, error: { code: error.code ?? -32603, message: error.message } })
	);
	pending.add(work);
	void work.finally(() => pending.delete(work));
});
lines.on("close", () => void Promise.allSettled(pending).then(() => Promise.allSettled([db?.end(), cards?.closeCardBrowser()])));
