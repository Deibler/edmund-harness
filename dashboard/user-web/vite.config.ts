import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * Four pages that share their components and their look:
 *
 * index.html, the USER portal: the page a person opens from their standing
 * /u/<key>/<token> link, served by the dashboard's public listener.
 *   /u/:key/:token         → dist/index.html
 *   /portal/assets/*       → dist/assets/*  (hence `base`)
 *   /u/:key/:token/data    → the page's JSON (routes/portal.ts)
 *
 * chat.html, the website people talk to Edmund on, served by its own listener
 * at its own address (dashboard/server/chat/). To work on it, build with
 * `vite build --watch` beside `bun scripts/webchat-demo.ts`.
 *
 * group.html, on the same site: what he is doing for a group, for anyone in it
 * who has the link. It is only looked at.
 *
 * card.html, which nobody opens: the pictures links are shown with.
 *
 * In dev, `vite` proxies the portal's prefixes to the local dashboard.
 */
export default defineConfig({
  base: "/portal/",
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@api": path.resolve(__dirname, "../server"),
    },
  },
  server: {
    port: 5174,
    strictPort: true,
    proxy: {
      "/u": { target: "http://localhost:4749", changeOrigin: true },
      "/brand": { target: "http://localhost:4749", changeOrigin: true },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      input: ["index.html", "chat.html", "group.html", "card.html"].map((page) => path.resolve(__dirname, page)),
    },
  },
});
