import sharp from "sharp";
import { expect, test } from "vitest";
import { photoSeriesKey, photoVisualHash } from "./commons-photo.js";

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
