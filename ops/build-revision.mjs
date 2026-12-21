// Read only the checked-out main ref, never copy repository metadata to the image.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";

let revision;
try {
	const head = readFileSync("/source/.git/HEAD", "utf8").trim();
	const sha = head === "ref: refs/heads/main" ? readFileSync("/source/.git/refs/heads/main", "utf8").trim() : head;
	if (/^[a-f0-9]{40}$/.test(sha)) revision = sha.slice(0, 12);
} catch {
	// A source archive may not have a checkout.
}
if (!revision) {
	const hash = createHash("sha256");
	for (const dir of ["dist", "prompts", "public"]) {
		for (const file of readdirSync(dir, { withFileTypes: true, recursive: true })
			.filter(x => x.isFile())
			.map(x => x.parentPath + "/" + x.name)
			.sort()) {
			hash.update(file).update(readFileSync(file));
		}
	}
	revision = "build-" + hash.digest("hex").slice(0, 12);
}
writeFileSync("dist/revision", revision);
