/**
 * Cards as files (apps/api/data/crisis-cards/), so a written card never has to go through the model again:
 * `pnpm policy cards export` writes them, `pnpm policy cards import` puts them into another database.
 *
 * Policy, law and source IDs are row numbers of one database, so a file also carries what identifies them
 * anywhere: a policy's name, a law's 全國法規資料庫 pcode (in its URL) and an official source's URL. Import
 * looks each up and rewrites the IDs; a card that cites something the database does not hold is refused.
 *
 * News text is copyrighted and stays out of the files: only the story's headline, link, date and section,
 * and the short quotes screening kept as evidence. A story that was never crawled into the database gets a
 * stub source (no text), so the card still links to it and the prefilter never screens it.
 */
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { modelErrors, type ApiModels } from "../../validation.js";
import { cardStatuses, type CardStatus } from "./schema.js";

type Card = ApiModels["CrisisCard"];

export const cardFileFormat = "crisis-card@1";

/** apps/api/data/crisis-cards, from both src/features/cards and dist/features/cards. */
export const cardDirectory = fileURLToPath(new URL("../../../data/crisis-cards/", import.meta.url));

/** A file is named after its story, which is the same in every database (card numbers are not). */
export const cardFileName = (file: CardFile) => `${file.news.sourceName}-${file.news.newsId}.json`;

const cardFileSchema = z.object({
	format: z.literal(cardFileFormat),
	status: z.enum(cardStatuses),
	lifeDomain: z.string().nullable(),
	crisisType: z
		.string()
		.regex(/^[A-H]$/)
		.nullable(),
	news: z.object({
		sourceName: z.string().min(1),
		newsId: z.string().min(1),
		title: z.string(),
		url: z.url(),
		publisher: z.string(),
		publishedDate: z.string().nullable(),
		section: z.string().nullable()
	}),
	screening: z.record(z.string(), z.unknown()),
	card: z.record(z.string(), z.unknown()),
	issues: z.array(z.string()),
	screenModel: z.string().nullable(),
	screenPrompt: z.string().nullable(),
	cardModel: z.string().nullable(),
	cardPrompt: z.string().nullable()
});

export type CardFile = z.infer<typeof cardFileSchema>;

/** One written card as a file. Throws if the card has not been written. */
export async function exportCard(db: Pool, id: string): Promise<CardFile> {
	const { rows } = await db.query<Omit<CardFile, "format" | "news" | "card"> & { card: Card | null; news: CardFile["news"] }>(
		`SELECT c.status, c.life_domain AS "lifeDomain", c.crisis_type AS "crisisType", c.screening, c.content_json AS card, c.issues,
			c.screen_model AS "screenModel", c.screen_prompt AS "screenPrompt", c.card_model AS "cardModel", c.card_prompt AS "cardPrompt",
			jsonb_build_object('sourceName', r.source_name, 'newsId', s.external_id, 'title', COALESCE(s.summary, ''), 'url', s.link,
				'publisher', COALESCE(s.publisher, ''), 'publishedDate', s.published_at::text, 'section', s.meta->>'section') AS news
		FROM crisis_card c JOIN source s ON s.id = c.source_id JOIN raw_document r ON r.id = s.raw_document_id WHERE c.id = $1`,
		[id]
	);
	const row = rows[0];
	if (!row) throw new Error(`No card ${id}`);
	if (!row.card) throw new Error(`card-${id} has not been written (status ${row.status})`);
	return { format: cardFileFormat, ...row, card: row.card as unknown as Record<string, unknown> };
}

const lawPcode = (url: string) => new URL(url).searchParams.get("pcode");

/** Rewrite the card's policy and source IDs for this database. Returns the problems when something is missing. */
async function remap(client: PoolClient, card: Card): Promise<{ card: Card; missing: string[] }> {
	const missing: string[] = [];
	const policies = new Map<string, ApiModels["CrisisPolicy"]>();
	const seen = new Set<string>();
	for (const policy of [...card.back.solutions.map(solution => solution.policy), ...card.back.relatedPolicies]) {
		if (seen.has(policy.name)) continue;
		seen.add(policy.name);
		const { rows } = await client.query<{ id: string; hasPage: boolean }>(
			`SELECT p.id::text, EXISTS (SELECT 1 FROM generated_page g WHERE g.policy_id = p.id) AS "hasPage" FROM policy p WHERE p.name = $1 ORDER BY p.id LIMIT 1`,
			[policy.name]
		);
		if (rows[0]) policies.set(policy.name, { ...policy, id: rows[0].id, hasPage: rows[0].hasPage });
		else missing.push(`政策「${policy.name}」`);
	}
	const sources = new Map<string, string>();
	for (const source of card.back.solutions.flatMap(solution => solution.sources)) {
		if (seen.has(source.id)) continue;
		seen.add(source.id);
		const pcode = source.id.startsWith("law-") ? lawPcode(source.url) : null;
		const { rows } = pcode
			? await client.query<{ id: string }>("SELECT 'law-' || id AS id FROM law WHERE moj_pcode = $1 AND NOT abandoned ORDER BY id LIMIT 1", [pcode])
			: await client.query<{ id: string }>(
					`SELECT s.id::text FROM source s LEFT JOIN raw_document r ON r.id = s.raw_document_id
					WHERE s.is_official AND COALESCE(s.link, r.url) = $1 ORDER BY s.id LIMIT 1`,
					[source.url]
				);
		if (rows[0]) sources.set(source.id, rows[0].id);
		else missing.push(`來源「${source.title}」(${source.url})`);
	}
	const policy = (item: ApiModels["CrisisPolicy"]) => policies.get(item.name) ?? item;
	return {
		missing,
		card: {
			...card,
			back: {
				...card.back,
				solutions: card.back.solutions.map(solution => ({
					...solution,
					policy: policy(solution.policy),
					sources: solution.sources.map(source => ({ ...source, id: sources.get(source.id) ?? source.id }))
				})),
				relatedPolicies: card.back.relatedPolicies.map(policy)
			}
		}
	};
}

/** The story's source row: the crawled one when the database has it, else a stub without text. */
async function newsSource(client: PoolClient, news: CardFile["news"]) {
	const found = await client.query<{ id: string }>(
		`SELECT s.id::text FROM source s JOIN raw_document r ON r.id = s.raw_document_id WHERE r.source_name = $1 AND s.external_id = $2 ORDER BY s.id LIMIT 1`,
		[news.sourceName, news.newsId]
	);
	if (found.rows[0]) return found.rows[0].id;
	const hash = createHash("sha256").update(`card-file:${news.url}`).digest("hex");
	const raw = await client.query<{ id: string }>(
		`INSERT INTO raw_document (url, source_name, content_hash, raw_json) VALUES ($1, $2, $3, $4)
		ON CONFLICT (url, content_hash) DO UPDATE SET url = EXCLUDED.url RETURNING id::text`,
		[news.url, news.sourceName, hash, { importedFrom: cardFileFormat }]
	);
	const inserted = await client.query<{ id: string }>(
		`INSERT INTO source (raw_document_id, is_official, link, publisher, published_at, summary, external_id, meta)
		VALUES ($1, false, $2, $3, $4, $5, $6, $7) RETURNING id::text`,
		[raw.rows[0]!.id, news.url, news.publisher, news.publishedDate, news.title, news.newsId, { section: news.section }]
	);
	return inserted.rows[0]!.id;
}

export type ImportResult = { file: string; id?: string; created?: boolean; missing?: string[] };

/**
 * Put one card file into the database: the card for its story is created, or replaced when one exists.
 * Nothing is written when the card cites something this database does not hold.
 */
export async function importCard(db: Pool, value: unknown, file: string): Promise<ImportResult> {
	const parsed = cardFileSchema.safeParse(value);
	if (!parsed.success) throw new Error(`${file}: ${parsed.error.issues.map(issue => `${issue.path.join(".")} ${issue.message}`).join("; ")}`);
	const data = parsed.data;
	const errors = modelErrors("CrisisCard", data.card, 5);
	if (errors.length) throw new Error(`${file}: the card does not match CrisisCard: ${errors.join("; ")}`);
	const client = await db.connect();
	try {
		await client.query("BEGIN");
		const { card, missing } = await remap(client, data.card as unknown as Card);
		if (missing.length) {
			await client.query("ROLLBACK");
			return { file, missing };
		}
		const sourceId = await newsSource(client, data.news);
		const status: CardStatus = data.status;
		const { rows } = await client.query<{ id: string; created: boolean }>(
			`INSERT INTO crisis_card (source_id, status, life_domain, crisis_type, screening, issues, screen_model, screen_prompt, card_model, card_prompt,
				reviewed_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CASE WHEN $2 = 'approved' THEN now() END)
			ON CONFLICT (source_id) DO UPDATE SET status = EXCLUDED.status, life_domain = EXCLUDED.life_domain, crisis_type = EXCLUDED.crisis_type,
				screening = EXCLUDED.screening, issues = EXCLUDED.issues, screen_model = EXCLUDED.screen_model, screen_prompt = EXCLUDED.screen_prompt,
				card_model = EXCLUDED.card_model, card_prompt = EXCLUDED.card_prompt, reviewed_at = EXCLUDED.reviewed_at, rejection_reason = NULL, updated_at = now()
			RETURNING id::text, (xmax = 0) AS created`,
			[sourceId, status, data.lifeDomain, data.crisisType, data.screening, data.issues, data.screenModel, data.screenPrompt, data.cardModel, data.cardPrompt]
		);
		const id = rows[0]!.id;
		const content: Card = { ...card, id: `card-${id}` };
		const solutions = content.back.solutions;
		await client.query(
			`UPDATE crisis_card SET audit = NULL, audit_status = NULL, audit_model = NULL, audit_prompt = NULL, audited_at = NULL
			WHERE id = $1 AND content_json IS DISTINCT FROM $2::jsonb`,
			[id, content]
		);
		await client.query("UPDATE crisis_card SET content_json = $2, cited_ids = $3, policy_ids = $4::bigint[] WHERE id = $1", [
			id,
			content,
			[...new Set(solutions.flatMap(solution => solution.sources.map(source => source.id)))],
			[...new Set([...solutions.map(solution => solution.policy.id), ...content.back.relatedPolicies.map(policy => policy.id)])]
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
