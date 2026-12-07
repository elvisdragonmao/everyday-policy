import { readFile } from "node:fs/promises";
import { readConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { AiService } from "./features/ai/service.js";
import { isPolicyId } from "./features/policies/catalog.js";
import { generate } from "./features/policies/generate.js";
import { fingerprint, publish } from "./features/policies/publication.js";
import { seedDemo } from "./features/policies/seed.js";

const config = readConfig();
const db = createPool(config);
const [command, value] = process.argv.slice(2);
try {
	if (command === "seed") {
		console.info(await seedDemo(db));
	} else if (command === "generate" && value) {
		console.info(await generate(db, new AiService(db, config), value));
	} else if (command === "smoke") {
		const ai = new AiService(db, config);
		if (ai.mode !== "openai" || !config.OPENAI_API_KEY) throw new Error("Set OPENAI_API_KEY and AI_MODE=openai before running the paid smoke test");
		const result = await ai.rewrite({ description: "想查長者健保費補助。", input: "text" }, 1, []);
		console.info({ provider: "openai", model: ai.model, validResponse: Boolean(result.query || result.keywords.length || result.clarification) });
	} else if (command === "publish" && value) {
		const { policyId, page } = JSON.parse(await readFile(value, "utf8")) as { policyId?: string; page?: unknown };
		if (typeof policyId !== "string" || !isPolicyId(policyId)) throw new Error("Expected a valid policyId in the input file");
		console.info({ policyId, written: await publish(db, policyId, page, { hash: fingerprint(page), model: "manual" }) });
	} else {
		throw new Error("Usage: policy-cli seed | generate <policy ID> | publish <file.json> | smoke");
	}
} finally {
	await db.end();
}
