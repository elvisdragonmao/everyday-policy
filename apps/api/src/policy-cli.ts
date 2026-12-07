import { readFile } from "node:fs/promises";
import { readConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { providerSchema, runNative } from "./features/ai/native.js";
import { isPolicyId } from "./features/policies/catalog.js";
import { importCover } from "./features/policies/covers.js";
import { generate } from "./features/policies/generate.js";
import { fingerprint, publish } from "./features/policies/publication.js";
import { seedDemo } from "./features/policies/seed.js";

const [command, value, mode = "mock", model] = process.argv.slice(2);
if (command === "smoke") {
	const provider = providerSchema.parse(value);
	const result = (await runNative(provider, 'Reply only with the exact JSON object {"ok":true}. Do not use any tools.')) as { ok?: boolean } | null;
	if (result?.ok !== true) throw new Error("The native CLI returned an unexpected smoke-test result");
	console.info({ provider, validResponse: true });
} else {
	const db = createPool(readConfig());
	try {
		if (command === "seed") {
			console.info(await seedDemo(db));
		} else if (command === "cover" && value && isPolicyId(value)) {
			console.info(await importCover(db, value, process.stdin));
		} else if (command === "generate" && value) {
			console.info(await generate(db, value, mode === "mock" ? mode : providerSchema.parse(mode), model));
		} else if (command === "publish" && value) {
			const { policyId, page } = JSON.parse(await readFile(value, "utf8")) as { policyId?: string; page?: unknown };
			if (typeof policyId !== "string" || !isPolicyId(policyId)) throw new Error("Expected a valid policyId in the input file");
			console.info({ policyId, written: await publish(db, policyId, page, { hash: fingerprint(page), model: "manual" }) });
		} else {
			throw new Error("Usage: policy-cli seed | cover <policy ID> < cover.json | generate <policy ID> [mock|codex|claude] [model] | publish <file.json> | smoke <codex|claude>");
		}
	} finally {
		await db.end();
	}
}
