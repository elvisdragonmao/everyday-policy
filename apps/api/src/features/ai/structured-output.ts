type Schema = {
	type?: string | string[];
	properties?: Record<string, Schema>;
	required?: string[];
	items?: Schema;
	anyOf?: Schema[];
	oneOf?: Schema[];
	enum?: unknown[];
	const?: unknown;
	[key: string]: unknown;
};

function acceptsNull(schema: Schema): boolean {
	if ("const" in schema) return schema.const === null;
	if (schema.enum) return schema.enum.includes(null);
	if (schema.anyOf) return schema.anyOf.some(acceptsNull);
	if (schema.oneOf) return schema.oneOf.some(acceptsNull);
	return schema.type === "null" || (Array.isArray(schema.type) && schema.type.includes("null"));
}

/** Codex requires every object property; use null on the wire for fields we normally omit. */
export function codexOutputSchema(schema: Schema): Schema {
	const result = { ...schema };
	if (schema.properties) {
		const required = new Set(schema.required);
		result.properties = Object.fromEntries(
			Object.entries(schema.properties).map(([key, field]) => {
				const strict = codexOutputSchema(field);
				return [key, required.has(key) || acceptsNull(field) ? strict : { anyOf: [strict, { type: "null" }] }];
			})
		);
		result.required = Object.keys(schema.properties);
		result.additionalProperties = false;
	}
	if (schema.items) result.items = codexOutputSchema(schema.items);
	if (schema.anyOf) result.anyOf = schema.anyOf.map(codexOutputSchema);
	if (schema.oneOf) result.oneOf = schema.oneOf.map(codexOutputSchema);
	return result;
}

/** Restore omitted values before validating with the original application schema. */
export function decodeCodexOutput(value: unknown, schema: Schema): unknown {
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) {
		const items = schema.items;
		return items ? value.map(item => decodeCodexOutput(item, items)) : value;
	}
	if (!schema.properties) return value;
	const fields = schema.properties;
	const required = new Set(schema.required);
	return Object.fromEntries(
		Object.entries(value).flatMap(([key, fieldValue]) => {
			const field = fields[key];
			if (!field) return [[key, fieldValue]];
			if (fieldValue === null && !required.has(key) && !acceptsNull(field)) return [];
			return [[key, decodeCodexOutput(fieldValue, field)]];
		})
	);
}

/** Claude's JSON grammar omits numeric and length bounds. Keep those instructions visible to
 * the model, then let the caller validate its answer with the original Zod schema. */
export function anthropicOutputSchema(schema: Schema): Schema {
	const result = { ...schema };
	const bounds: string[] = [];
	for (const key of ["minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems"]) {
		if (!(key in result) || (key === "minItems" && result[key] === 1)) continue;
		bounds.push(`${key}: ${result[key]}`);
		delete result[key];
	}
	if (bounds.length) result.description = [schema.description, ...bounds].filter(Boolean).join(", ");
	if (schema.properties) {
		result.additionalProperties = false;
		result.properties = Object.fromEntries(Object.entries(schema.properties).map(([name, field]) => [name, anthropicOutputSchema(field)]));
	}
	if (schema.items) result.items = anthropicOutputSchema(schema.items);
	if (schema.anyOf) result.anyOf = schema.anyOf.map(anthropicOutputSchema);
	return result;
}
