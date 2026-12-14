import { expect, test } from "vitest";
import { revisionFeedback, settledStatus, type Audit } from "./audit.js";

const item = (result: "pass" | "fail" | "uncertain", check = "事實陳述有依據"): Audit["items"][number] => ({
	check,
	content: "故事中的數字",
	evidence: result === "pass" ? "新聞原文：……" : "查無依據",
	evidenceIds: [],
	result,
	problem: result === "pass" ? "" : "新聞沒有這個數字",
	suggestion: result === "pass" ? "" : "刪除這個數字"
});

test("an approved verdict with a failed or uncertain finding goes to a person instead", () => {
	expect(settledStatus({ items: [item("pass")], status: "approved", summary: "" })).toBe("approved");
	expect(settledStatus({ items: [item("pass"), item("uncertain")], status: "approved", summary: "" })).toBe("pending_review");
	expect(settledStatus({ items: [item("fail")], status: "revision_required", summary: "" })).toBe("revision_required");
	expect(settledStatus({ items: [item("pass")], status: "rejected", summary: "" })).toBe("rejected");
});

test("only the flagged findings go back to the card step", () => {
	const feedback = revisionFeedback({ items: [item("pass"), item("fail", "改編沒有扭曲事實")], status: "revision_required", summary: "" });
	expect(feedback).toBe("- 【改編沒有扭曲事實】新聞沒有這個數字　建議：刪除這個數字");
});
