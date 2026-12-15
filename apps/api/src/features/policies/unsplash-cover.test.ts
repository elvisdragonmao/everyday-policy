import { expect, test, vi } from "vitest";
import { findUnsplashCover } from "./unsplash-cover.js";

test("skips reused Unsplash photos and tracks a new hotlinked photo", async () => {
	const query = vi.fn(async (sql: string, values?: string[]) => ({ rowCount: Number(sql.startsWith("INSERT") && values?.[0] !== "already-used") }));
	const client = { query, release: vi.fn() };
	const db = { connect: async () => client } as unknown as Parameters<typeof findUnsplashCover>[0];
	const photo = {
		id: "photo_1",
		description: "Computer classroom at a school in Taiwan",
		alt_description: "A computer classroom in Taiwan",
		urls: { regular: "https://images.unsplash.com/photo-1?ixid=existing" },
		links: { download_location: "https://api.unsplash.com/photos/photo_1/download?ixid=existing" },
		user: { name: "Test author", links: { html: "https://unsplash.com/@author" } }
	};
	const request = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(
			Response.json({
				results: [
					{
						...photo,
						id: "elsewhere",
						description: "Computer classroom in London",
						alt_description: "Classroom in England",
						links: { download_location: "https://api.unsplash.com/photos/elsewhere/download" }
					},
					{ ...photo, id: "already-used", links: { download_location: "https://api.unsplash.com/photos/already-used/download" } },
					photo
				]
			})
		)
		.mockResolvedValueOnce(Response.json({ url: "https://images.unsplash.com/photo-1" }));
	vi.stubGlobal("fetch", request);
	vi.stubEnv("UNSPLASH_ACCESS_KEY", "demo-key");
	try {
		const cover = await findUnsplashCover(db, { title: "資訊教育", queries: ["Taiwan computer classroom"] });
		expect(cover).toMatchObject({ provider: "unsplash", credit: "Test author", creditUrl: "https://unsplash.com/@author?utm_source=everyday_policy&utm_medium=referral" });
		expect(new URL(cover!.src).searchParams.get("ixid")).toBe("existing");
		expect(request).toHaveBeenCalledTimes(2);
		expect(request.mock.calls[0]![1]?.headers).toMatchObject({ Authorization: "Client-ID demo-key" });
		expect(String(request.mock.calls[1]![0])).toBe("https://api.unsplash.com/photos/photo_1/download?ixid=existing");
		expect(query).toHaveBeenCalledWith("ROLLBACK");
		expect(query).toHaveBeenLastCalledWith("COMMIT");
	} finally {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
	}
});
