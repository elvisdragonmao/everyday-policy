import { z } from "zod";

const environmentSchema = z.object({
	NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
	PGHOST: z.string().min(1).default("127.0.0.1"),
	PGPORT: z.coerce.number().int().min(1).max(65535).default(5432),
	POSTGRES_PASSWORD: z.string().min(1),
	WEB_ROOT: z.string().min(1).optional(),
	ADMIN_MASTER_PASSWORD: z.preprocess(value => (value === "" ? undefined : value), z.string().min(16).max(256).optional()),
	CODEX_HOME: z.string().min(1).optional(),
	ANTHROPIC_API_KEY: z.string().optional(),
	TRUST_PROXY_HOST: z.string().optional(),
	AI_MODE: z.enum(["mock", "openai", "auto"]).default("auto"),
	OPENAI_API_KEY: z.string().optional(),
	OPENAI_MODEL: z.string().min(1).default("gpt-5-mini"),
	OPENAI_DAILY_REQUEST_LIMIT: z.coerce.number().int().positive().max(10000).default(100),
	DEMO_DATA: z
		.enum(["true", "false"])
		.optional()
		.transform(value => (value === undefined ? undefined : value === "true"))
});

export function readConfig() {
	return environmentSchema.parse(process.env);
}
