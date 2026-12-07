import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [react(), tailwindcss()],
	build: {
		rolldownOptions: {
			input: [fileURLToPath(new URL("./index.html", import.meta.url)), fileURLToPath(new URL("./api-docs/index.html", import.meta.url))]
		}
	},
	server: {
		strictPort: true,
		proxy: {
			"^/api(?:/|$)": "http://127.0.0.1:3000"
		}
	}
});
