import { searchResponseSchema, type SearchMode } from "@everyday-policy/contracts";

export async function postSearch(query: string, mode: SearchMode, signal?: AbortSignal) {
	const response = await fetch("/api/search", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ query, mode }),
		signal
	});
	if (!response.ok) {
		throw new Error("Search request failed");
	}
	return searchResponseSchema.parse(await response.json());
}
