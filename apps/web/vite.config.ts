import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import { analytics } from "./vite.analytics";

export default defineConfig(({ mode }) => ({
	plugins: [
		react(),
		tailwindcss(),
		analytics(loadEnv(mode, process.cwd(), "VITE_")),
		{
			name: "api-docs-slash",
			configureServer(server) {
				server.middlewares.use((request, response, next) => {
					const [path, query] = request.url?.split("?", 2) ?? [];
					if (path !== "/api-docs" || !["GET", "HEAD"].includes(request.method ?? "")) return next();
					response.writeHead(307, { Location: "/api-docs/" + (query ? "?" + query : "") });
					response.end();
				});
			}
		}
	],
	build: {
		rolldownOptions: {
			input: [fileURLToPath(new URL("./index.html", import.meta.url)), fileURLToPath(new URL("./api-docs/index.html", import.meta.url))]
		}
	},
	server: {
		strictPort: true,
		proxy: {
			"^/api(?:/|$)": { target: "http://127.0.0.1:3000", changeOrigin: false }
		}
	}
}));
