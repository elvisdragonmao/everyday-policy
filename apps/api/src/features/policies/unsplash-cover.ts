import type { Pool } from "pg";
import { z } from "zod";
import type { ApiModels } from "../../validation.js";
import { matchesCoverQuery } from "./commons-photo.js";

const apiOrigin = "https://api.unsplash.com";
const photoResult = z.object({
	id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
	description: z.string().nullable(),
	alt_description: z.string().nullable(),
	urls: z.object({ regular: z.url() }),
	links: z.object({ download_location: z.url() }),
	user: z.object({ name: z.string().min(1), links: z.object({ html: z.url() }) })
});
const resultList = z.object({ results: z.array(z.unknown()) });

type Search = { title: string; queries: string[] };
type Cover = NonNullable<ApiModels["PolicyCard"]["cover"]>;

export async function findUnsplashCover(db: Pool, input: Search, signal?: AbortSignal): Promise<Cover | undefined> {
	const key = process.env.UNSPLASH_ACCESS_KEY?.trim();
	if (!key) return;
	const deadline = AbortSignal.timeout(8_000);
	const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
	const headers = { Authorization: "Client-ID " + key, "Accept-Version": "v1" };

	try {
		for (const term of [...new Set(input.queries.map(query => query.trim()).filter(Boolean))].slice(0, 2)) {
			const search = new URL("/search/photos", apiOrigin);
			search.search = new URLSearchParams({ query: term, per_page: "8", orientation: "landscape", content_filter: "high" }).toString();
			const response = await fetch(search, { signal: bounded, headers, redirect: "error" });
			if (!response.ok) {
				await response.body?.cancel();
				throw new Error("Unsplash search HTTP " + response.status);
			}
			const { results } = resultList.parse(await response.json());
			for (const result of results) {
				const parsed = photoResult.safeParse(result);
				if (!parsed.success) continue;
				const photo = parsed.data;
				const primary = photo.description ?? photo.alt_description ?? "";
				const details = [photo.description, photo.alt_description].filter(Boolean).join(" ");
				if (!matchesCoverQuery(term, primary, details)) continue;
				if (/\b(?:taiwan|taipei)\b/i.test(term) && !/taiwan|taipei|台灣|臺灣|台北|臺北/i.test(details)) continue;

				const image = new URL(photo.urls.regular);
				const profile = new URL(photo.user.links.html);
				const download = new URL(photo.links.download_location);
				if (image.origin !== "https://images.unsplash.com" || profile.origin !== "https://unsplash.com" || download.origin !== apiOrigin || download.pathname !== `/photos/${photo.id}/download`)
					continue;
				if ([image, profile, download].some(url => url.username || url.password)) continue;
				image.searchParams.set("w", "960");
				image.searchParams.set("q", "75");
				profile.searchParams.set("utm_source", "everyday_policy");
				profile.searchParams.set("utm_medium", "referral");
				const client = await db.connect();
				try {
					await client.query("BEGIN");
					const claim = await client.query("INSERT INTO unsplash_cover_use(photo_id) VALUES ($1) ON CONFLICT DO NOTHING", [photo.id]);
					if (!claim.rowCount) {
						await client.query("ROLLBACK");
						continue;
					}
					const tracked = await fetch(download, { signal: bounded, headers, redirect: "error" });
					await tracked.body?.cancel();
					if (!tracked.ok) throw new Error("Unsplash publication tracking HTTP " + tracked.status);
					await client.query("COMMIT");
					return { src: image.href, alt: input.title + "的主題照片", credit: photo.user.name, creditUrl: profile.href, provider: "unsplash" };
				} catch (error) {
					await client.query("ROLLBACK");
					throw error;
				} finally {
					client.release();
				}
			}
		}
	} catch (error) {
		if (signal?.aborted) throw error;
		const reason = error instanceof Error ? (error.message.match(/^Unsplash (?:search|publication tracking) HTTP [0-9]+$/)?.[0] ?? error.name) : "UnknownError";
		console.warn(JSON.stringify({ event: "photo_search_failed", provider: "unsplash", reason }));
	}
	signal?.throwIfAborted();
	return undefined;
}
