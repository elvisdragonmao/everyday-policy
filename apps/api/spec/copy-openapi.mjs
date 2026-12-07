import { copyFile, mkdir, rename, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const generated = fileURLToPath(new URL("../../../packages/contracts/src/generated/", import.meta.url));
const reference = fileURLToPath(new URL("../../web/public/api-docs/", import.meta.url));

await mkdir(reference, { recursive: true });
await rename(generated + "@typespec/openapi3/openapi.json", generated + "openapi.json");
await rm(generated + "@typespec", { recursive: true, force: true });
await copyFile(generated + "openapi.json", reference + "openapi.json");
