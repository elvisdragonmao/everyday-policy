import type { components, paths } from "@everyday-policy/contracts";
import { useQuery } from "@tanstack/react-query";
import createClient from "openapi-fetch";

export const api = createClient<paths>({ baseUrl: "", credentials: "same-origin" });
export type Models = components["schemas"];

export function useAccount() {
	return useQuery({
		queryKey: ["account"],
		queryFn: async ({ signal }) => {
			const response = await api.GET("/api/account/session", { signal });
			if (!response.data) throw new Error(response.error?.message ?? "暫時無法確認登入狀態");
			return response.data.account ?? null;
		}
	});
}
