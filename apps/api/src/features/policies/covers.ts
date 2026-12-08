import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import type { ApiModels } from "../../validation.js";
import { validImage } from "../ai/image.js";

const maxImageBytes = 2_000_000;
const maxBase64Length = Math.ceil(maxImageBytes / 3) * 4;
const coverInput = z.object({
	base64: z.string().max(maxBase64Length),
	alt: z.string().trim().min(1).max(300),
	credit: z.string().trim().min(1).max(300).optional(),
	creditUrl: z
		.url({ protocol: /^https?$/ })
		.max(2_048)
		.optional()
});

export type StoredCover = { alt: string; credit?: string; creditUrl?: string; checksum: string };

export const coverMetadata = `CASE WHEN cover.policy_id IS NOT NULL THEN
	jsonb_strip_nulls(jsonb_build_object('alt', cover.alt, 'credit', cover.credit, 'creditUrl', cover.credit_url, 'checksum', cover.checksum))
END`;

export function coverLink(id: string, cover: StoredCover): ApiModels["PolicyCover"] {
	const { checksum, ...metadata } = cover;
	return { ...metadata, src: `/api/policy-covers/${id}?v=${checksum.slice(0, 16)}` };
}

export async function importCover(db: Pool, policyId: string, input: AsyncIterable<Buffer>) {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of input) {
		size += chunk.length;
		if (size > maxBase64Length + 16_384) throw new Error("Cover input is too large");
		chunks.push(chunk);
	}
	const parsed = coverInput.safeParse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
	if (!parsed.success) throw new Error("Expected WebP base64, alt text and optional credit and creditUrl");
	const { base64, alt, credit, creditUrl } = parsed.data;
	if (!validImage({ contentType: "image/webp", base64 })) throw new Error("Expected a WebP image encoded as base64");
	const image = Buffer.from(base64, "base64");
	if (image.length > maxImageBytes) throw new Error("Cover image is too large");
	const checksum = createHash("sha256").update(image).digest("hex");
	await db.query(
		`INSERT INTO policy_cover (policy_id, image, alt, credit, credit_url, checksum) VALUES ($1,$2,$3,$4,$5,$6)
		ON CONFLICT (policy_id) DO UPDATE SET image=EXCLUDED.image, alt=EXCLUDED.alt, credit=EXCLUDED.credit,
			credit_url=EXCLUDED.credit_url, checksum=EXCLUDED.checksum`,
		[policyId, image, alt, credit, creditUrl, checksum]
	);
	return { policyId, bytes: image.length };
}
