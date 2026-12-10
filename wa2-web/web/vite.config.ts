import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const siteUrl = (process.env.VITE_SITE_URL || "https://setsuna.rocks").replace(/\/+$/, "");
let resolvedOutDir = fileURLToPath(new URL("./dist", import.meta.url));

function walkRelativeFiles(dir: string, base = dir, skipTopDirs?: ReadonlySet<string>): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const isRoot = dir === base;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (isRoot && entry.isDirectory() && skipTopDirs?.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkRelativeFiles(full, base));
    } else {
      out.push(path.relative(base, full).replace(/\\/g, "/"));
    }
  }
  return out;
}

export default defineConfig({
  base: "./",
  plugins: [
    {
      name: "wa2-site-url",
      transformIndexHtml(html) {
        return siteUrl === "https://setsuna.rocks"
          ? html
          : html.replaceAll("https://setsuna.rocks", siteUrl);
      },
    },
    {
      name: "wa2-sw-manifest",
      apply: "build",
      configResolved(cfg) {
        resolvedOutDir = path.resolve(cfg.root, cfg.build.outDir);
      },
      closeBundle() {
        const distDir = resolvedOutDir;
        const swPath = path.join(distDir, "sw.js");
        if (!existsSync(swPath)) return;

        // Only precache the lightweight engine shell; never descend into BYOA
        // data/assets trees (which may hold tens of thousands of local files).
        const files = walkRelativeFiles(distDir, distDir, new Set(["data", "assets"])).filter((rel) => {
          if (rel === "sw.js" || rel === "_headers" || rel === "robots.txt" || rel === "sitemap.xml") return false;
          if (rel === "og-image.png") return false;
          return true;
        }).sort();

        const precache = ["./", ...files.map((f) => `./${f}`)];
        const hash = createHash("sha256");
        for (const f of files) {
          hash.update(f);
          hash.update(readFileSync(path.join(distDir, f)));
        }
        const version = hash.digest("hex").slice(0, 12);

        const raw = readFileSync(swPath, "utf8");
        const precacheRe = /const PRECACHE_URLS = \[[^\]]*\]; \/\/ __WA2_PRECACHE__/;
        if (!raw.includes("__WA2_SW_VERSION__") || !precacheRe.test(raw)) {
          throw new Error("wa2-sw-manifest: sw.js is missing __WA2_SW_VERSION__ or __WA2_PRECACHE__ markers");
        }
        const updated = raw
          .replace("__WA2_SW_VERSION__", version)
          .replace(precacheRe, `const PRECACHE_URLS = ${JSON.stringify(precache)};`);
        writeFileSync(swPath, updated, "utf8");
      },
    },
  ],
  // Keep the player bundle out of `assets/`: that directory is the BYOA game
  // asset root (manifest.json, bg/, voice/, ...), and pack_site.py copies
  // both trees into the same self-contained package.
  build: { outDir: "dist", target: "es2022", assetsDir: "static" },
  // BYOA asset/data trees can hold tens of thousands of files; watching them
  // exhausts the host's inotify budget and makes the dev server hang/ENOSPC.
  // They are build inputs served statically, not source to hot-reload.
  server: { watch: { ignored: ["**/public/assets/**", "**/public/data/**", "**/dist/**"] } },
});
