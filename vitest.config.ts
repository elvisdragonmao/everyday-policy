import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["db/**/*.test.ts", "{apps,packages}/**/src/**/*.test.ts"],
		// DB-backed tests talk to a real ParadeDB; run them serially and give the pool time.
		fileParallelism: false,
		testTimeout: 15_000
	}
});
