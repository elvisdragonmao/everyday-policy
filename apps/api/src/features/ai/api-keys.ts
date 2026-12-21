import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ApiProvider } from "./providers.js";

// The app and policy CLI share an owner-only directory, mounted as a separate volume in Compose.
const directory = () => join(homedir(), ".config", "everyday-policy", "api-keys");
const pathFor = (provider: ApiProvider) => join(directory(), provider);

export async function readApiKey(provider: ApiProvider): Promise<string | undefined> {
	try {
		return (await readFile(pathFor(provider), "utf8")).trim() || undefined;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
}

/** Replace a verified key atomically. A failed write must leave the current key usable. */
export async function saveApiKey(provider: ApiProvider, key: string) {
	await mkdir(directory(), { recursive: true, mode: 0o700 });
	const file = pathFor(provider);
	const temporary = file + "." + randomUUID();
	try {
		await writeFile(temporary, key, { flag: "wx", mode: 0o600 });
		await rename(temporary, file);
	} finally {
		await rm(temporary, { force: true });
	}
}

export async function removeApiKey(provider: ApiProvider) {
	await rm(pathFor(provider), { force: true });
}
