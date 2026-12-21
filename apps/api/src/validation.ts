import { apiSpecification, type components } from "@everyday-policy/contracts";
import { Ajv } from "ajv";
import type { FastifyReply } from "fastify";
import { createRequire } from "node:module";

import { markFailure } from "./telemetry.js";

export type ApiModels = components["schemas"];
const schemaId = "https://everyday-policy.local/openapi";
const validator = new Ajv({ strict: false });
const addFormats = createRequire(import.meta.url)("ajv-formats") as (ajv: Ajv, formats: string[]) => void;
addFormats(validator, ["uri", "date", "int32", "double"]);
validator.addSchema({ $id: schemaId, components: apiSpecification.components });

export function readModel<Name extends keyof ApiModels>(name: Name, value: unknown): ApiModels[Name] | undefined {
	const validate = validator.getSchema<ApiModels[Name]>(schemaId + "#/components/schemas/" + name);
	if (validate?.(value)) return value as ApiModels[Name];
}

/** Why a value fails a model, for logs: the first few schema errors as "path message". */
export function modelErrors(name: keyof ApiModels, value: unknown, limit = 3) {
	const validate = validator.getSchema(schemaId + "#/components/schemas/" + name);
	if (!validate || validate(value)) return [];
	return (validate.errors ?? []).slice(0, limit).map(error => `${error.instancePath || "/"} ${error.message ?? "is invalid"}`);
}

export function problem(reply: FastifyReply, status: number, code: string, message: string) {
	return reply.code(status).send({ code, message, errorId: markFailure(reply, code) });
}

export function jsonError(reply: FastifyReply, error: unknown) {
	return reply.code(503).send({ code: "unavailable", message: "暫時無法使用", errorId: markFailure(reply, "unavailable", undefined, error) });
}
