import type { components, paths } from "@everyday-policy/contracts";
import createClient from "openapi-fetch";

export const api = createClient<paths>({ baseUrl: "", credentials: "same-origin" });
export type Models = components["schemas"];
