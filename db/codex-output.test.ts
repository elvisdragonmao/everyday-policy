import { expect, test } from "vitest";
import { codexOutputSchema, decodeCodexOutput } from "../apps/api/src/features/ai/structured-output.js";
import { generatedPageSchema, jsonSchema } from "../apps/api/src/features/pages/schema.js";

test("Codex accepts the generation schema without requiring invented optional values", () => {
	const schema = jsonSchema(generatedPageSchema);
	const strict = codexOutputSchema(schema);
	const chart = strict.properties!.backgroundCharts!.items!;
	expect(chart.required).toEqual(Object.keys(chart.properties!));
	expect(chart.properties!.headline?.anyOf).toContainEqual({ type: "null" });
	const wire = {
		title: "農業用水",
		category: "環境能源",
		summary: [{ text: "政策背景", sourceIds: ["42"] }],
		background: [],
		backgroundCharts: [{ kind: "metric", title: "資料", headline: null, points: [{ label: "甲", value: 1, displayValue: null }], sourceIds: ["42"] }],
		schemes: [{ title: "措施", state: "現行", description: "細節", steps: [{ title: "申請", detail: null, date: null, current: false }], sourceIds: ["42"] }],
		relatedPolicyIds: []
	};
	const restored = generatedPageSchema.parse(decodeCodexOutput(wire, schema));
	expect(restored.backgroundCharts[0]).not.toHaveProperty("headline");
	expect(restored.backgroundCharts[0]?.points[0]).not.toHaveProperty("displayValue");
	expect(restored.schemes[0]?.steps).toEqual([{ title: "申請", current: false }]);
	expect(wire.backgroundCharts[0]?.headline).toBeNull();
});

test("Decoding preserves explicit nulls declared by the original schema", () => {
	const schema = { properties: { note: { type: ["string", "null"] }, title: { type: "string" } } };
	expect(decodeCodexOutput({ note: null, title: null }, schema)).toEqual({ note: null });
});
