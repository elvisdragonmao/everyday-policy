import "@scalar/api-reference/style.css";

import { createApiReference } from "@scalar/api-reference";

createApiReference("#api-reference", {
	url: "./openapi.json",
	theme: "default"
});
