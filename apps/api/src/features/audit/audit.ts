/**
 * The independent audit shared by 人生慘局卡 (prompts/crisis-audit.md) and 每日一政策 (prompts/quiz-audit.md).
 * A separate model call, which did not write the content, breaks it into checkable statements and verifies
 * each against its sources (through the policy tools), finding by finding, then gives a verdict:
 *
 * - approved: every check passed. A person still approves the content.
 * - revision_required: fixable from the data at hand; the findings go back to the writing step as feedback.
 * - pending_review: ambiguous or conflicting data; a person decides.
 * - rejected: no reliable source, a policy that does not exist, or no real link. The content is rejected.
 *
 * The verdict is checked against the findings: "approved" with a failed or uncertain finding becomes
 * pending_review, so a careless verdict can never let content through.
 */
import type { Pool } from "pg";
import { z } from "zod";
import { runNative } from "../ai/native.js";
import type { AiChoice } from "../ai/settings.js";
import { jsonSchema } from "../pages/schema.js";

const citation = z.string().regex(/^(?:\d{1,19}|law-\d{1,19})$/);
export const auditStatuses = ["approved", "revision_required", "pending_review", "rejected"] as const;
export type AuditStatus = (typeof auditStatuses)[number];

export const auditSchema = z.object({
	items: z
		.array(
			z.object({
				check: z.string().max(40),
				content: z.string().max(400),
				evidence: z.string().max(500),
				evidenceIds: z.array(citation).max(6),
				result: z.enum(["pass", "fail", "uncertain"]),
				problem: z.string().max(400),
				suggestion: z.string().max(400)
			})
		)
		.min(1)
		.max(40),
	status: z.enum(auditStatuses),
	summary: z.string().max(400)
});

export type Audit = z.infer<typeof auditSchema>;

/** The verdict the findings allow: a failed or uncertain finding never yields "approved". */
export function settledStatus(audit: Audit): AuditStatus {
	const flagged = audit.items.some(item => item.result !== "pass");
	return audit.status === "approved" && flagged ? "pending_review" : audit.status;
}

/** The findings to send back to the writing step, for content the audit returned for revision. */
export function revisionFeedback(audit: Audit) {
	const problems = audit.items.filter(item => item.result !== "pass");
	return problems.map(item => `- 【${item.check}】${item.problem}${item.suggestion ? `　建議：${item.suggestion}` : ""}`).join("\n");
}

/** How many findings are not a pass. */
export const flaggedCount = (audit: Audit) => audit.items.filter(item => item.result !== "pass").length;

export const modelName = (choice: AiChoice) => (choice.model ? `${choice.provider}:${choice.model}` : choice.provider);

/** One audit call: the prompt, then the content and its sources as JSON. Returns the findings and the settled verdict. */
export async function runAudit(db: Pool, choice: AiChoice, prompt: string, heading: string, input: unknown, trace: string): Promise<{ audit: Audit; status: AuditStatus }> {
	const output = await runNative(choice.provider, `${prompt}\n\n## ${heading}\n${JSON.stringify(input)}`, {
		model: choice.model,
		effort: choice.effort,
		schema: jsonSchema(auditSchema),
		tools: db,
		timeoutMs: 8 * 60_000,
		trace
	});
	const parsed = auditSchema.safeParse(output);
	if (!parsed.success) throw new Error(`audit does not match the schema: ${parsed.error.issues[0]?.message ?? "invalid"}`);
	return { audit: parsed.data, status: settledStatus(parsed.data) };
}
