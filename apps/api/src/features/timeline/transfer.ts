/**
 * Timeline cards as files (apps/api/data/timeline/), like cards/transfer.ts and quiz/transfer.ts: export
 * writes written cards, import puts them into another database. Policy IDs are matched by name, laws by
 * their 全國法規資料庫 pcode, sources by URL; a card that names or cites something missing is refused.
 */
import { fileURLToPath } from "node:url";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { modelErrors, type ApiModels } from "../../validation.js";

type Card = ApiModels["TimelineCard"];
type Citation = Card["story"]["before"]["sources"][number];

export const timelineFileFormat = "timeline-card@1";

/** apps/api/data/timeline, from both src/features/timeline and dist/features/timeline. */
export const timelineDirectory = fileURLToPath(new URL("../../../data/timeline/", import.meta.url));

/** A file is named after its policy (a policy has one card in play), which is the same in every database. */
export const timelineFileName = (file: TimelineFile) => `${file.policyName.replace(/[\\/:*?"<>|\s]+/g, "-")}.json`;

const timelineFileSchema = z.object({
	format: z.literal(timelineFileFormat),
	status: z.enum(["pending_review", "approved"]),
	policyName: z.string().min(1),
	lawPcode: z.string().min(1),
	selection: z.record(z.string(), z.unknown()),
	card: z.record(z.string(), z.unknown()),
	issues: z.array(z.string()),
	model: z.string().nullable(),
	prompt: z.string().nullable()
});

export type TimelineFile = z.infer<typeof timelineFileSchema>;

/** One written card as a file. Throws if the card has not been written or was turned down. */
export async function exportCard(db: Pool, id: string): Promise<TimelineFile> {
	const { rows } = await db.query<Omit<TimelineFile, "format" | "status" | "card"> & { status: string; card: Card | null }>(
		`SELECT t.status, p.name AS "policyName", l.moj_pcode AS "lawPcode", t.selection, t.content_json AS card, t.issues, t.model, t.prompt
		FROM timeline_card t JOIN policy p ON p.id = t.policy_id JOIN law l ON l.id = t.law_id WHERE t.id = $1`,
		[id]
	);
	const row = rows[0];
	if (!row) throw new Error(`No card ${id}`);
	if (!row.card || (row.status !== "pending_review" && row.status !== "approved")) throw new Error(`timeline-${id} is not a written card in play (status ${row.status})`);
	return { format: timelineFileFormat, ...row, status: row.status, card: row.card as unknown as Record<string, unknown> };
}

const lawPcode = (url: string) => new URL(url).searchParams.get("pcode");

async function remap(client: PoolClient, card: Card): Promise<{ card: Card; missing: string[] }> {
	const missing = new Set<string>();
	const policies = new Map<string, { id: string; hasPage: boolean }>();
	for (const name of new Set([card.policy.name, ...card.relatedPolicies.map(policy => policy.name)])) {
		const { rows } = await client.query<{ id: string; hasPage: boolean }>(
			`SELECT p.id::text, EXISTS (SELECT 1 FROM generated_page g WHERE g.policy_id = p.id) AS "hasPage" FROM policy p WHERE p.name = $1 ORDER BY p.id LIMIT 1`,
			[name]
		);
		if (rows[0]) policies.set(name, rows[0]);
		else missing.add(`政策「${name}」`);
	}
	const sections = [card.story.before, card.story.change, card.story.now];
	const cited = new Map([...sections.flatMap(part => part.sources), ...card.policy.statusSources].map(source => [source.id, source]));
	const sources = new Map<string, string>();
	for (const source of cited.values()) {
		const pcode = source.id.startsWith("law-") ? lawPcode(source.url) : null;
		const { rows } = pcode
			? await client.query<{ id: string }>("SELECT 'law-' || id AS id FROM law WHERE moj_pcode = $1 ORDER BY id LIMIT 1", [pcode])
			: await client.query<{ id: string }>(
					`SELECT s.id::text FROM source s LEFT JOIN raw_document r ON r.id = s.raw_document_id
					WHERE s.is_official AND COALESCE(s.link, r.url) = $1 ORDER BY s.id LIMIT 1`,
					[source.url]
				);
		if (rows[0]) sources.set(source.id, rows[0].id);
		else missing.add(`來源「${source.title}」(${source.url})`);
	}
	const cite = (items: Citation[]) => items.map(source => ({ ...source, id: sources.get(source.id) ?? source.id }));
	const main = policies.get(card.policy.name);
	return {
		missing: [...missing],
		card: {
			...card,
			story: {
				...card.story,
				before: { ...card.story.before, sources: cite(card.story.before.sources) },
				change: { ...card.story.change, sources: cite(card.story.change.sources) },
				now: { ...card.story.now, sources: cite(card.story.now.sources) }
			},
			policy: { ...card.policy, ...(main ?? {}), statusSources: cite(card.policy.statusSources) },
			relatedPolicies: card.relatedPolicies.map(policy => ({ ...policy, ...(policies.get(policy.name) ?? {}) }))
		}
	};
}

export type ImportResult = { file: string; id?: string; created?: boolean; missing?: string[] };

/** Put one card file into the database: created, or replaced when its policy has one in play. */
export async function importCard(db: Pool, value: unknown, file: string): Promise<ImportResult> {
	const parsed = timelineFileSchema.safeParse(value);
	if (!parsed.success) throw new Error(`${file}: ${parsed.error.issues.map(issue => `${issue.path.join(".")} ${issue.message}`).join("; ")}`);
	const data = parsed.data;
	const errors = modelErrors("TimelineCard", data.card, 5);
	if (errors.length) throw new Error(`${file}: the card does not match TimelineCard: ${errors.join("; ")}`);
	const client = await db.connect();
	try {
		await client.query("BEGIN");
		const { card, missing } = await remap(client, data.card as unknown as Card);
		const law = await client.query<{ id: string }>("SELECT id::text FROM law WHERE moj_pcode = $1 ORDER BY id LIMIT 1", [data.lawPcode]);
		if (!law.rows[0]) missing.push(`法規 pcode ${data.lawPcode}`);
		if (missing.length) {
			await client.query("ROLLBACK");
			return { file, missing };
		}
		const { rows } = await client.query<{ id: string; created: boolean }>(
			`INSERT INTO timeline_card (policy_id, law_id, status, selection, issues, model, prompt, reviewed_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $3 = 'approved' THEN now() END)
			ON CONFLICT (policy_id) WHERE status <> 'rejected' DO UPDATE SET law_id = EXCLUDED.law_id, status = EXCLUDED.status,
				selection = EXCLUDED.selection, issues = EXCLUDED.issues, model = EXCLUDED.model, prompt = EXCLUDED.prompt,
				reviewed_at = EXCLUDED.reviewed_at, rejection_reason = NULL, updated_at = now()
			RETURNING id::text, (xmax = 0) AS created`,
			[card.policy.id, law.rows[0]!.id, data.status, data.selection, data.issues, data.model, data.prompt]
		);
		const id = rows[0]!.id;
		const content: Card = { ...card, id: `timeline-${id}` };
		const sections = [content.story.before, content.story.change, content.story.now];
		await client.query(
			`UPDATE timeline_card SET audit = NULL, audit_status = NULL, audit_model = NULL, audit_prompt = NULL, audited_at = NULL
			WHERE id = $1 AND content_json IS DISTINCT FROM $2::jsonb`,
			[id, content]
		);
		await client.query("UPDATE timeline_card SET content_json = $2, cited_ids = $3, policy_ids = $4::bigint[] WHERE id = $1", [
			id,
			content,
			[...new Set(sections.flatMap(part => part.sources.map(source => source.id)))],
			[content.policy.id, ...content.relatedPolicies.map(policy => policy.id)]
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
