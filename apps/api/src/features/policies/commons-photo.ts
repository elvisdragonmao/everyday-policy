import { PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Pool } from "pg";
import sharp from "sharp";
import { z } from "zod";
import type { ApiModels } from "../../validation.js";
import { coverBucket, photoCoverPath } from "./photo-covers.js";

const commonsHost = "commons.wikimedia.org";
const imageHosts = new Set(["upload.wikimedia.org", "thumb.wikimedia.org"]);
const headers = { "user-agent": "EverydayPolicy/1.0 (https://everyday-policy.elvismao.com/)" };
const allowedImageTypes = new Set(["image/jpeg", "image/png", "image/webp"]);
const maxImageBytes = 6_000_000;
const commonsResponse = z.object({
	error: z.object({ code: z.string() }).optional(),
	query: z
		.object({
			pages: z.array(
				z.object({
					index: z.number().optional(),
					pageid: z.number(),
					title: z.string(),
					imageinfo: z
						.array(
							z.object({
								mime: z.string(),
								thumburl: z.string().optional(),
								descriptionurl: z.string(),
								thumbwidth: z.number().optional(),
								thumbheight: z.number().optional(),
								extmetadata: z.record(z.string(), z.object({ value: z.string() }))
							})
						)
						.optional()
				})
			)
		})
		.optional()
});
type Cover = NonNullable<ApiModels["PolicyCard"]["cover"]>;

function excerpt(html: string) {
	return html
		.replace(/<[^>]*>/g, " ")
		.replaceAll("&nbsp;", " ")
		.replaceAll("&amp;", "&")
		.replaceAll("&quot;", '"')
		.replace(/\s+/g, " ")
		.trim();
}

function licenseFor(value: string) {
	const match = /^CC BY(-SA)? (2\.0|2\.5|3\.0|4\.0)$/.exec(value);
	if (match) return { license: value, licenseUrl: `https://creativecommons.org/licenses/${match[1] ? "by-sa" : "by"}/${match[2]}/` };
	if (value === "CC0") return { license: value, licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/" };
	if (value === "Public domain") return { license: "公有領域", licenseUrl: undefined };
}

const genericWords = new Set(["taiwan", "taipei", "photo", "image", "building", "public", "office", "center", "service", "ministry", "department", "administration", "台灣", "臺灣"]);

export function matchesCoverQuery(query: string, title: string, description: string) {
	const tokens = (text: string) =>
		text
			.toLowerCase()
			.normalize("NFKC")
			.match(/[a-z0-9]{3,}|\p{Script=Han}+/gu) ?? [];
	const subject = [...new Set(tokens(query))].filter(word => !genericWords.has(word));
	const name = title.toLowerCase().normalize("NFKC");
	const words = new Set(tokens(title + " " + description));
	const matches = (word: string) => words.has(word) || (/\p{Script=Han}/u.test(word) && (name + description).includes(word));
	const inTitle = new Set(tokens(title));
	return subject.some(word => inTitle.has(word) || (/\p{Script=Han}/u.test(word) && name.includes(word))) && subject.filter(matches).length >= Math.min(2, subject.length);
}

export function photoSeriesKey(fileTitle: string) {
	const canonical = fileTitle
		.normalize("NFKC")
		.toLowerCase()
		.replace(/^file:/, "")
		.replace(/\.[a-z0-9]+$/, "")
		.replace(/[\p{P}\s]+/gu, " ")
		.trim()
		.replace(/\s+(?:[a-z]\d{0,3}|[0-9]{1,3})$/, "");
	return createHash("sha256").update(canonical).digest("hex");
}

export async function photoVisualHash(body: Buffer) {
	const pixels = await sharp(body).resize(9, 8, { fit: "fill" }).toColourspace("b-w").removeAlpha().raw().toBuffer();
	return Array.from({ length: 8 }, (_, y) => Array.from({ length: 8 }, (_, x) => (pixels[y * 9 + x]! > pixels[y * 9 + x + 1]! ? "1" : "0")).join("")).join("");
}

type Lookup = { mode: "text" | "title" | "category"; term: string };

async function search(lookup: Lookup, queries: string[], signal: AbortSignal) {
	const { mode, term } = lookup;
	const parameters: Record<string, string> =
		mode === "category"
			? { generator: "categorymembers", gcmtitle: "Category:" + term, gcmtype: "file", gcmlimit: "12" }
			: mode === "title"
				? { titles: term }
				: { generator: "search", gsrsearch: term.replace(/[:"|]/g, " ") + " filetype:bitmap", gsrnamespace: "6", gsrlimit: "10" };
	const url = new URL(`https://${commonsHost}/w/api.php`);
	url.search = new URLSearchParams({
		action: "query",
		...parameters,
		prop: "imageinfo",
		iiprop: "url|extmetadata|size|mime",
		iiurlwidth: "960",
		iiextmetadatafilter: "LicenseShortName|Artist|Attribution|Restrictions|ImageDescription",
		format: "json",
		formatversion: "2"
	}).toString();
	const load = async () => {
		const response = await fetch(url, { headers, signal, redirect: "error" });
		if (!response.ok) throw new Error("Commons search HTTP " + response.status);
		return commonsResponse.parse(await response.json());
	};
	let decoded = await load();
	if (mode === "text" && decoded.error?.code === "cirrussearch-too-busy-error") {
		await delay(1_500, undefined, { signal });
		decoded = await load();
	}
	if (decoded.error) {
		const error = new Error("Commons search unavailable");
		error.name = decoded.error.code === "cirrussearch-too-busy-error" ? "CommonsSearchBusy" : "CommonsSearchError";
		throw error;
	}
	const matchingQueries = mode === "category" ? queries : [term];
	return (decoded.query?.pages ?? [])
		.sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
		.flatMap(candidate => {
			const photo = candidate.imageinfo?.[0];
			if (!photo?.thumburl || !allowedImageTypes.has(photo.mime) || (photo.thumbwidth ?? 0) < 500 || (photo.thumbheight ?? 0) < 300) return [];
			const info = photo.extmetadata;
			const description = excerpt(info.ImageDescription?.value ?? "");
			if (info.Restrictions?.value || (mode !== "title" && !matchingQueries.some(query => matchesCoverQuery(query, candidate.title, description)))) return [];
			const license = licenseFor(info.LicenseShortName?.value ?? "");
			const author = excerpt(info.Attribution?.value ?? info.Artist?.value ?? "").slice(0, 220);
			if (!license || (!author && license.license.startsWith("CC BY"))) return [];
			const source = new URL(photo.descriptionurl);
			if (source.protocol !== "https:" || source.hostname !== commonsHost || !source.pathname.startsWith("/wiki/File:")) return [];
			return [{ sourceId: "commons:" + candidate.pageid, series: photoSeriesKey(candidate.title), url: photo.thumburl, credit: author || "Wikimedia Commons", creditUrl: source.href, ...license }];
		});
}

async function transcode(value: string, signal: AbortSignal) {
	const url = new URL(value);
	if (url.protocol !== "https:" || !imageHosts.has(url.hostname) || url.port || url.username || url.password || !url.pathname.startsWith("/wikipedia/commons/")) return;
	url.search = "";
	const response = await fetch(url, { headers, signal, redirect: "error" });
	if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maxImageBytes || !allowedImageTypes.has(response.headers.get("content-type") ?? "")) {
		await response.body?.cancel();
		return;
	}
	let size = 0;
	const parts: Buffer[] = [];
	for await (const part of response.body) {
		size += part.byteLength;
		if (size > maxImageBytes) return;
		parts.push(Buffer.from(part));
	}
	const body = Buffer.concat(parts);
	const jpeg = body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff;
	const png = body.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
	const webp = body.toString("ascii", 0, 4) === "RIFF" && body.toString("ascii", 8, 12) === "WEBP";
	if (!jpeg && !png && !webp) return;
	return sharp(body, { limitInputPixels: 16_000_000 }).autoOrient().resize({ width: 960, height: 720, fit: "inside", withoutEnlargement: true }).avif({ quality: 75, effort: 4 }).toBuffer();
}

export async function findQuestionCover(
	db: Pool,
	storage: S3Client,
	input: { title: string; category: string; queries: string[]; categories?: string[]; exactTitles?: boolean },
	signal?: AbortSignal
): Promise<Cover | undefined> {
	const deadline = AbortSignal.timeout(20_000);
	const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
	const queries = [...new Set(input.queries.map(query => query.trim()).filter(Boolean))].slice(0, 3);
	const text: Lookup[] = queries.map(term => ({ mode: input.exactTitles && term.startsWith("File:") ? "title" : "text", term }));
	const categories = [...new Set(input.categories?.map(category => category.trim().replace(/^Category:\s*/i, "")).filter(Boolean))].slice(0, 2);
	const browse: Lookup[] = categories.map(term => ({ mode: "category", term }));
	// Give the category lookup its own chance before long-running text searches consume the deadline.
	const lookups = [...text.slice(0, 1), ...browse, ...text.slice(1)];
	const attempted = new Set<string>();
	for (const lookup of lookups) {
		if (bounded.aborted) break;
		try {
			const lookupSignal = AbortSignal.any([bounded, AbortSignal.timeout(7_000)]);
			const candidates = await search(lookup, queries, lookupSignal);
			for (const { sourceId, series, url, ...credit } of candidates) {
				if (bounded.aborted || attempted.size >= 10) break;
				if (attempted.has(sourceId)) continue;
				attempted.add(sourceId);
				const used = await db.query("SELECT 1 FROM photo_cover WHERE source_id=$1 OR series_key=$2", [sourceId, series]);
				if (used.rowCount) continue;
				const body = await transcode(url, bounded).catch(() => undefined);
				if (!body || body.length > 500_000) continue;
				const checksum = createHash("sha256").update(body).digest("hex");
				const visualHash = await photoVisualHash(body);
				const similar = await db.query("SELECT 1 FROM photo_cover WHERE checksum=$1 OR bit_count(visual_hash # $2::bit(64)) <= 6 LIMIT 1", [checksum, visualHash]);
				if (similar.rowCount) continue;
				const key = "commons-" + checksum;
				const filename = key + ".avif";
				await storage.send(new PutObjectCommand({ Bucket: coverBucket, Key: filename, Body: body, ContentType: "image/avif" }), { abortSignal: bounded });
				const alt = input.title + "的主題照片";
				const client = await db.connect();
				try {
					await client.query("BEGIN");
					// Recheck perceptual similarity after any concurrent cover reservation commits.
					await client.query("SELECT pg_advisory_xact_lock(846371039)");
					const inserted = await client.query(
						`INSERT INTO photo_cover (key,category,keywords,alt,credit,credit_url,checksum,source_id,license,license_url,series_key,visual_hash)
						SELECT $1,$2,'{}',$3,$4,$5,$6,$7,$8,$9,$10,$11::bit(64)
						WHERE NOT EXISTS (SELECT 1 FROM photo_cover WHERE checksum=$6 OR bit_count(visual_hash # $11::bit(64)) <= 6)
						ON CONFLICT DO NOTHING`,
						[key, input.category, alt, credit.credit, credit.creditUrl, checksum, sourceId, credit.license, credit.licenseUrl ?? null, series, visualHash]
					);
					await client.query("COMMIT");
					if (inserted.rowCount) return { src: photoCoverPath + filename, alt, ...credit };
				} catch (error) {
					await client.query("ROLLBACK");
					throw error;
				} finally {
					client.release();
				}
			}
		} catch (error) {
			if (signal?.aborted) throw error;
			const message = error instanceof Error ? error.name : "UnknownError";
			console.warn(JSON.stringify({ event: "photo_search_failed", provider: "wikimedia-commons", mode: lookup.mode, reason: message }));
		}
	}
	signal?.throwIfAborted();
	return undefined;
}
