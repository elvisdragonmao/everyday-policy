import { z } from "zod";

const environmentSchema = z.object({
	NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
	PGHOST: z.string().min(1).default("127.0.0.1"),
	PGPORT: z.coerce.number().int().min(1).max(65535).default(5432),
	POSTGRES_PASSWORD: z.string().min(1),
	WEB_ROOT: z.string().min(1).optional(),
	// The Qwen3 embed sidecar, used to embed the query for hybrid/policy search. Keyword search needs
	// no model, so a missing/unreachable sidecar only degrades those two modes to keyword.
	EMBED_ENDPOINT: z.string().url().default("http://127.0.0.1:8000")
});

export function readConfig() {
	return environmentSchema.parse(process.env);
}
