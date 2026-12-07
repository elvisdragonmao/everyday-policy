import type { ApiModels } from "../../validation.js";

export function validImage(image: ApiModels["AnalysisImage"]) {
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(image.base64) || image.base64.length % 4 !== 0) return false;
	const data = Buffer.from(image.base64, "base64");
	if (data.toString("base64") !== image.base64) return false;
	switch (image.contentType) {
		case "image/png":
			return data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
		case "image/jpeg":
			return data.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"));
		case "image/webp":
			return data.subarray(0, 4).toString() === "RIFF" && data.subarray(8, 12).toString() === "WEBP";
	}
}
