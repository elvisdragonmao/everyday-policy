import { readFileSync } from "node:fs";
import { z } from "zod";

const environmentSchema = z.object({
	NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
	PGHOST: z.string().min(1).default("127.0.0.1"),
	PGPORT: z.coerce.number().int().min(1).max(65535).default(5432),
	POSTGRES_PASSWORD: z.string().min(1),
	WEB_ROOT: z.string().min(1).optional(),
	ADMIN_MASTER_PASSWORD: z.preprocess(value => (value === "" ? undefined : value), z.string().min(16).max(256).optional()),
	CODEX_HOME: z.string().min(1).optional(),
	POLICY_MODEL_URL: z.url().optional(),
	POLICY_MODEL_NAME: z.string().min(1).default("qwen3.5:2b"),
	TRUST_PROXY_HOST: z.string().optional(),
	DEMO_DATA: z
		.enum(["true", "false"])
		.optional()
		.transform(value => (value === undefined ? undefined : value === "true"))
});

export function readConfig() {
	const config = { ...process.env };
	const passwordFile = process.env.ADMIN_MASTER_PASSWORD_FILE;
	if (!config.ADMIN_MASTER_PASSWORD && passwordFile) {
		try {
			config.ADMIN_MASTER_PASSWORD = readFileSync(passwordFile, "utf8").trim();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return environmentSchema.parse(config);
}
