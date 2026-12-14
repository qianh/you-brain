import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { atelierCss } from "./atelier-css.js";
import { atelier, atelierThemes } from "./src/lib/atelier.js";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const target = env.VITE_DAEMON_URL || "http://127.0.0.1:3921";
  return {
    plugins: [react(), {
      name: "atelier-themes",
      transformIndexHtml(html) {
        const modes = Object.fromEntries(atelierThemes.map((name) => [name, atelier[name].dark]));
        return {
          html: html.replace("__ATELIER_MODES__", JSON.stringify(modes)),
          tags: [{ tag: "style", children: atelierCss, injectTo: "head" }],
        };
      },
    }],
    server: {
      host: "127.0.0.1",
      proxy: {
        "/api": {
          target,
          changeOrigin: true,
          ws: true,
          rewriteWsOrigin: true,
        },
      },
    },
    build: {
      outDir: "dist",
      emptyOutDir: true,
    },
  };
});
