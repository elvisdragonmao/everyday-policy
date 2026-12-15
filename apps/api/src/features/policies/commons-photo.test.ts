import sharp from "sharp";
import { expect, test, vi } from "vitest";
import { findQuestionCover, photoSeriesKey, photoVisualHash } from "./commons-photo.js";

test("different file suffixes from one photo series share a reservation", () => {
	const first = photoSeriesKey("File:2023 Former Household Registration Office, Yanpu Township j.jpg");
	expect(first).toBe(photoSeriesKey("File:2023 Former Household Registration Office, Yanpu Township j4.jpg"));
	expect(first).not.toBe(photoSeriesKey("File:Hengchun Township Household Registration Office 01.jpg"));
});

test("the visual hash reflects the direction of a grayscale gradient", async () => {
	const image = (reverse: boolean) =>
		sharp(Buffer.from(Array.from({ length: 72 }, (_, index) => (reverse ? 8 - (index % 9) : index % 9) * 28)), { raw: { width: 9, height: 8, channels: 1 } })
			.png()
			.toBuffer();
	expect(await photoVisualHash(await image(false))).toBe("0".repeat(64));
	expect(await photoVisualHash(await image(true))).toBe("1".repeat(64));
});

test("a busy Commons search retries and can continue through the subject category", async () => {
	const request = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.json({ error: { code: "cirrussearch-too-busy-error" } }))
		.mockResolvedValueOnce(Response.json({ error: { code: "cirrussearch-too-busy-error" } }))
		.mockResolvedValueOnce(Response.json({ query: { pages: [] } }));
	vi.stubGlobal("fetch", request);
	try {
		// An empty search stays outside the database and object storage.
		const cover = await findQuestionCover({} as Parameters<typeof findQuestionCover>[0], {} as Parameters<typeof findQuestionCover>[1], {
			title: "新竹醫院",
			category: "醫療健康",
			queries: ["Hsinchu hospital"],
			categories: ["Hospitals in Hsinchu City"]
		});
		expect(cover).toBeUndefined();
		expect(request).toHaveBeenCalledTimes(3);
		const lookup = new URL(String(request.mock.calls[2]![0]));
		expect(lookup.searchParams.get("generator")).toBe("categorymembers");
		expect(lookup.searchParams.get("gcmtitle")).toBe("Category:Hospitals in Hsinchu City");
	} finally {
		vi.unstubAllGlobals();
	}
});
