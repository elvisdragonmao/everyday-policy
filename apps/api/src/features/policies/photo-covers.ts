import { CreateBucketCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Pool } from "pg";
import { z } from "zod";
import type { readConfig } from "../../config.js";
import { problem, type ApiModels } from "../../validation.js";
import type { Card, Page } from "./catalog.js";

export const coverBucket = "policy-covers";
const extension = ".avif";
export const photoCoverPath = "/api/photo-covers/";
const photoType = "image/avif";
const keyPattern = /^[a-z0-9][a-z0-9-]{0,79}$/;
const manifestSchema = z.array(
	z.object({
		key: z.string().regex(keyPattern),
		category: z.string().min(1),
		keywords: z.array(z.string().min(1)),
		alt: z.string().min(1),
		credit: z.string().min(1),
		creditUrl: z.url({ protocol: /^https$/ })
	})
);
type Cover = NonNullable<ApiModels["PolicyCard"]["cover"]>;
type PhotoConfig = Pick<ReturnType<typeof readConfig>, "COVER_S3_ENDPOINT" | "COVER_S3_CREDENTIALS_DIR">;

export async function photoStorage(config: PhotoConfig) {
	if (!config.COVER_S3_ENDPOINT) return;
	const directory = config.COVER_S3_CREDENTIALS_DIR;
	if (!directory) throw new Error("COVER_S3_CREDENTIALS_DIR is required");
	const [accessKeyId, secretAccessKey] = await Promise.all([readFile(join(directory, "access-key"), "utf8"), readFile(join(directory, "secret-key"), "utf8")]);
	return new S3Client({
		endpoint: config.COVER_S3_ENDPOINT,
		region: "us-east-1",
		forcePathStyle: true,
		requestChecksumCalculation: "WHEN_REQUIRED",
		responseChecksumValidation: "WHEN_REQUIRED",
		credentials: { accessKeyId: accessKeyId.trim(), secretAccessKey: secretAccessKey.trim() }
	});
}

function versionedCover(cover?: Cover) {
	if (cover?.src.startsWith(photoCoverPath) && keyPattern.test(cover.src.slice(photoCoverPath.length))) return { ...cover, src: cover.src + extension };
	return cover;
}

export function cardWithPhoto(card: Card): Card {
	return { ...card, cover: versionedCover(card.cover) };
}

export function pageWithPhoto(page: Page, selected?: Cover): Page {
	const cover = selected ?? versionedCover(page.cover ?? page.policy.cover);
	return { ...page, cover, policy: { ...page.policy, cover }, relatedPolicies: page.relatedPolicies.map(cardWithPhoto) };
}

function status(error: unknown) {
	return (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
}

export async function importPhotos(db: Pool, storage: S3Client, directory: string) {
	const manifest = manifestSchema.parse(JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")));
	try {
		await storage.send(new HeadBucketCommand({ Bucket: coverBucket }));
	} catch (error) {
		if (status(error) !== 404) throw error;
		await storage.send(new CreateBucketCommand({ Bucket: coverBucket }));
	}
	for (const photo of manifest) {
		const file = photo.key + extension;
		const body = await readFile(join(directory, file));
		if (body.length > 500_000 || body.toString("ascii", 4, 12) !== "ftypavif") throw new Error("Expected an AVIF photo under 500 KB: " + photo.key);
		const checksum = createHash("sha256").update(body).digest("hex");
		await storage.send(new PutObjectCommand({ Bucket: coverBucket, Key: file, Body: body, ContentType: photoType }));
		await db.query(
			`INSERT INTO photo_cover (key,category,keywords,alt,credit,credit_url,checksum) VALUES ($1,$2,$3,$4,$5,$6,$7)
			ON CONFLICT (key) DO UPDATE SET category=excluded.category, keywords=excluded.keywords, alt=excluded.alt,
			credit=excluded.credit, credit_url=excluded.credit_url, checksum=excluded.checksum`,
			[photo.key, photo.category, photo.keywords, photo.alt, photo.credit, photo.creditUrl, checksum]
		);
	}
	return { imported: manifest.length };
}

export function registerPhotoRoutes(app: FastifyInstance, db: Pool, storage: S3Client) {
	app.addHook("onClose", async () => storage.destroy());
	app.get<{ Params: { key: string } }>("/api/photo-covers/:key", async (request, reply) => {
		const file = request.params.key;
		const key = file.endsWith(extension) ? file.slice(0, -extension.length) : file;
		if (!keyPattern.test(key)) return problem(reply, 404, "cover_missing", "找不到政策封面");
		const { rows } = await db.query<{ checksum: string }>("SELECT checksum FROM photo_cover WHERE key=$1", [key]);
		if (!rows[0]) return problem(reply, 404, "cover_missing", "找不到政策封面");
		if (key === file) return reply.redirect(photoCoverPath + key + extension, 308);
		const etag = '"' + rows[0].checksum + '"';
		if (request.headers["if-none-match"] === etag) return reply.header("cache-control", "public, max-age=86400").header("etag", etag).code(304).send();
		try {
			const object = await storage.send(new GetObjectCommand({ Bucket: coverBucket, Key: file }), { abortSignal: AbortSignal.timeout(8000) });
			return reply.header("cache-control", "public, max-age=86400").header("etag", etag).type(photoType).send(object.Body);
		} catch (error) {
			if (status(error) === 404) return problem(reply, 404, "cover_missing", "找不到政策封面");
			request.log.warn({ err: error }, "Photo storage unavailable");
			return problem(reply, 503, "cover_unavailable", "圖片暫時無法讀取");
		}
	});
}
