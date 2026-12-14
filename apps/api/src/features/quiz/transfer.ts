/**
 * Questions as files (apps/api/data/quiz/), so a written question never has to go through the model again:
 * `pnpm policy quiz export` writes them, `pnpm policy quiz import` puts them into another database.
 *
 * Policy, law and source IDs are row numbers of one database, so a file also carries what identifies them
 * anywhere: a policy's name, a law's 全國法規資料庫 pcode (in its URL) and an official source's URL. Import
 * looks each up and rewrites the IDs; a question that names or cites something the database does not hold
 * is refused. Only written questions (pending_review or approved) are exported.
 */
import { fileURLToPath } from "node:url";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { modelErrors, type ApiModels } from "../../validation.js";

type Question = ApiModels["QuizQuestion"];
type Citation = Question["policyStatus"]["sources"][number];

export const quizFileFormat = "quiz-question@1";

/** apps/api/data/quiz, from both src/features/quiz and dist/features/quiz. */
export const quizDirectory = fileURLToPath(new URL("../../../data/quiz/", import.meta.url));

/** A file is named after its policy, which is the same in every database (question numbers are not); a policy has one question in play. */
export const quizFileName = (file: QuizFile) => `${file.policyName.replace(/[\\/:*?"<>|\s]+/g, "-")}.json`;

const quizFileSchema = z.object({
	format: z.literal(quizFileFormat),
	status: z.enum(["pending_review", "approved"]),
	policyName: z.string().min(1),
	selection: z.record(z.string(), z.unknown()),
	question: z.record(z.string(), z.unknown()),
	issues: z.array(z.string()),
	model: z.string().nullable(),
	prompt: z.string().nullable()
});

export type QuizFile = z.infer<typeof quizFileSchema>;

/** One written question as a file. Throws if the question has not been written or was turned down. */
export async function exportQuestion(db: Pool, id: string): Promise<QuizFile> {
	const { rows } = await db.query<Omit<QuizFile, "format" | "status" | "question"> & { status: string; question: Question | null }>(
		`SELECT q.status, p.name AS "policyName", q.selection, q.content_json AS question, q.issues, q.model, q.prompt
		FROM quiz_question q JOIN policy p ON p.id = q.policy_id WHERE q.id = $1`,
		[id]
	);
	const row = rows[0];
	if (!row) throw new Error(`No question ${id}`);
	if (!row.question || (row.status !== "pending_review" && row.status !== "approved")) throw new Error(`quiz-${id} is not a written question in play (status ${row.status})`);
	return { format: quizFileFormat, ...row, status: row.status, question: row.question as unknown as Record<string, unknown> };
}

const lawPcode = (url: string) => new URL(url).searchParams.get("pcode");

/** Rewrite the question's policy and source IDs for this database. Returns the problems when something is missing. */
async function remap(client: PoolClient, question: Question): Promise<{ question: Question; missing: string[] }> {
	// Each name and source is looked up once, so one that is missing is reported once.
	const missing = new Set<string>();
	const policies = new Map<string, ApiModels["QuizPolicy"]>();
	const names = new Set([question.policy, ...question.options.flatMap(option => option.feedback.relatedPolicies)].map(policy => policy.name));
	for (const name of names) {
		const { rows } = await client.query<{ id: string; hasPage: boolean }>(
			`SELECT p.id::text, EXISTS (SELECT 1 FROM generated_page g WHERE g.policy_id = p.id) AS "hasPage" FROM policy p WHERE p.name = $1 ORDER BY p.id LIMIT 1`,
			[name]
		);
		if (rows[0]) policies.set(name, { id: rows[0].id, name, hasPage: rows[0].hasPage });
		else missing.add(`政策「${name}」`);
	}
	const sources = new Map<string, string>();
	const cited = new Map([...question.policyStatus.sources, ...question.options.flatMap(option => option.feedback.sources)].map(source => [source.id, source]));
	for (const source of cited.values()) {
		const pcode = source.id.startsWith("law-") ? lawPcode(source.url) : null;
		const { rows } = pcode
			? await client.query<{ id: string }>("SELECT 'law-' || id AS id FROM law WHERE moj_pcode = $1 AND NOT abandoned ORDER BY id LIMIT 1", [pcode])
			: await client.query<{ id: string }>(
					`SELECT s.id::text FROM source s LEFT JOIN raw_document r ON r.id = s.raw_document_id
					WHERE s.is_official AND COALESCE(s.link, r.url) = $1 ORDER BY s.id LIMIT 1`,
					[source.url]
				);
		if (rows[0]) sources.set(source.id, rows[0].id);
		else missing.add(`來源「${source.title}」(${source.url})`);
	}
	const policy = (item: ApiModels["QuizPolicy"]) => {
		const found = policies.get(item.name);
		return found ? { ...item, id: found.id, hasPage: found.hasPage } : item;
	};
	const cite = (items: Citation[]) => items.map(source => ({ ...source, id: sources.get(source.id) ?? source.id }));
	return {
		missing: [...missing],
		question: {
			...question,
			policy: policy(question.policy),
			policyStatus: { ...question.policyStatus, sources: cite(question.policyStatus.sources) },
			options: question.options.map(option => ({
				...option,
				feedback: { ...option.feedback, relatedPolicies: option.feedback.relatedPolicies.map(policy), sources: cite(option.feedback.sources) }
			}))
		}
	};
}

export type ImportResult = { file: string; id?: string; created?: boolean; missing?: string[] };

/**
 * Put one question file into the database: the question for its policy is created, or replaced when one is
 * in play. Nothing is written when the question names or cites something this database does not hold.
 */
export async function importQuestion(db: Pool, value: unknown, file: string): Promise<ImportResult> {
	const parsed = quizFileSchema.safeParse(value);
	if (!parsed.success) throw new Error(`${file}: ${parsed.error.issues.map(issue => `${issue.path.join(".")} ${issue.message}`).join("; ")}`);
	const data = parsed.data;
	const errors = modelErrors("QuizQuestion", data.question, 5);
	if (errors.length) throw new Error(`${file}: the question does not match QuizQuestion: ${errors.join("; ")}`);
	const client = await db.connect();
	try {
		await client.query("BEGIN");
		const { question, missing } = await remap(client, data.question as unknown as Question);
		if (missing.length) {
			await client.query("ROLLBACK");
			return { file, missing };
		}
		const { rows } = await client.query<{ id: string; created: boolean }>(
			`INSERT INTO quiz_question (policy_id, status, life_domain, question_type, policy_status, status_as_of, selection, issues, model, prompt, reviewed_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CASE WHEN $2 = 'approved' THEN now() END)
			ON CONFLICT (policy_id) WHERE status <> 'rejected' DO UPDATE SET status = EXCLUDED.status, life_domain = EXCLUDED.life_domain,
				question_type = EXCLUDED.question_type, policy_status = EXCLUDED.policy_status, status_as_of = EXCLUDED.status_as_of,
				selection = EXCLUDED.selection, issues = EXCLUDED.issues, model = EXCLUDED.model, prompt = EXCLUDED.prompt,
				reviewed_at = EXCLUDED.reviewed_at, rejection_reason = NULL, updated_at = now()
			RETURNING id::text, (xmax = 0) AS created`,
			[
				question.policy.id,
				data.status,
				question.category.lifeDomain,
				question.category.questionType,
				question.policyStatus.status,
				question.policyStatus.asOf,
				data.selection,
				data.issues,
				data.model,
				data.prompt
			]
		);
		const id = rows[0]!.id;
		const content: Question = { ...question, id: `quiz-${id}` };
		const feedback = content.options.map(option => option.feedback);
		await client.query(
			`UPDATE quiz_question SET audit = NULL, audit_status = NULL, audit_model = NULL, audit_prompt = NULL, audited_at = NULL
			WHERE id = $1 AND content_json IS DISTINCT FROM $2::jsonb`,
			[id, content]
		);
		await client.query("UPDATE quiz_question SET content_json = $2, cited_ids = $3, policy_ids = $4::bigint[] WHERE id = $1", [
			id,
			content,
			[...new Set([...content.policyStatus.sources, ...feedback.flatMap(item => item.sources)].map(source => source.id))],
			[...new Set([content.policy.id, ...feedback.flatMap(item => item.relatedPolicies.map(policy => policy.id))])]
		]);
		await client.query("COMMIT");
		return { file, id, created: rows[0]!.created };
	} catch (error) {
		await client.query("ROLLBACK");
		throw error;
	} finally {
		client.release();
	}
}
