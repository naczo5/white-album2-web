#!/usr/bin/env node
// Repeatable browser smoke test for the player (no game assets required).
//
// Boots the Vite dev server on a free port (or uses WA2_SMOKE_URL), launches
// the locally cached Chromium through playwright-core, blocks `data/**` so
// the built-in asset-free demo is used for title, reader, save and load.
// A synthetic bilingual pack covers UI language changes across reloads.
//
//   npm run smoke
//   WA2_SMOKE_URL=http://127.0.0.1:5173 npm run smoke
//   WA2_CHROME=/path/to/chrome npm run smoke
//
// The browser is never downloaded by this script: playwright-core needs an
// existing executable (WA2_CHROME, or the Playwright cache path below).

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.WA2_CHROME || chromium.executablePath();
const EXTERNAL_URL = process.env.WA2_SMOKE_URL || "";
const STEP_TIMEOUT = 15_000;
const BOOT_TIMEOUT = 60_000;

const report = [];
/** Tail of the Vite output; printed only when the run fails. */
let viteLog = "";
function pass(step, detail = "") {
  report.push(`ok   ${step}${detail ? ` — ${detail}` : ""}`);
}
function fail(step, err) {
  const msg = err instanceof Error ? err.message : String(err);
  report.push(`FAIL ${step} — ${msg}`);
}
function printReport() {
  for (const line of report) console.log(line);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === "win32") child.kill();
    else process.kill(-child.pid, "SIGTERM");
  } catch {
    try { child.kill(); } catch { /* already gone */ }
  }
}

/** Remove ANSI SGR escape sequences (colour/bold) from terminal output. */
function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

/** Spawn `vite` from web/ on a free port and resolve once it prints its URL. */
async function startVite() {
  const viteBin = path.join(WEB_ROOT, "node_modules", ".bin",
    process.platform === "win32" ? "vite.cmd" : "vite");
  if (!existsSync(viteBin)) {
    throw new Error(`vite not installed at ${viteBin}; run npm install in wa2-web/web`);
  }
  const port = await freePort();
  // The smoke config is the normal dev app minus watchers for the huge,
  // gitignored public/assets and public/data BYOA trees (see that file).
  const child = spawn(viteBin, [
    "--config", "e2e/vite.smoke.config.mjs",
    "--host", "127.0.0.1",
    "--port", String(port),
    "--strictPort",
  ], {
    cwd: WEB_ROOT,
    detached: process.platform !== "win32",
    env: { ...process.env, BROWSER: "none" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  try {
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`vite did not print a URL within ${BOOT_TIMEOUT / 1000}s:\n${output}`));
      }, BOOT_TIMEOUT);
      const onData = (chunk) => {
        output += chunk.toString();
        viteLog = output;
        // Vite colours its banner when FORCE_COLOR/CI is set, splitting the
        // port with SGR escapes (`127.0.0.1:\x1b[1m5173\x1b[22m/`); strip them.
        const m = stripAnsi(output).match(/https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+\/?/);
        if (m) {
          clearTimeout(timer);
          resolve(m[0].replace(/\/?$/, "/"));
        }
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`vite exited before it was ready (code ${code}):\n${output}`));
      });
    });
    return { url, child };
  } catch (err) {
    killTree(child);
    throw err;
  }
}

/** Wait until the reader displays a real line and return its text. */
async function readLine(page) {
  const line = page.locator("#textbox .narrate, #textbox .say").first();
  await line.waitFor({ state: "visible", timeout: STEP_TIMEOUT });
  const text = (await line.innerText()).replace(/\s+/g, " ").trim();
  if (!text) throw new Error("dialogue line is empty");
  return text;
}

/** Vite's dependency optimizer reloads the page once on the first browser
 * visit. Absorb that reload in a throwaway context so the scenario below
 * never races a navigation or collects its aborted module requests. */
async function warmUp(browser, url) {
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  try {
    await page.route((u) => !u.pathname.startsWith("/@fs/") && u.pathname.includes("/data/"),
      (route) => route.fulfill({ status: 404, contentType: "application/json", body: "{}" }));
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: BOOT_TIMEOUT });
    await page.locator(".title-logo h1").waitFor({ state: "visible", timeout: STEP_TIMEOUT });
    await page.waitForLoadState("networkidle");
    // The optimize reload lands shortly after the first paint.
    await page.waitForTimeout(1500);
  } catch {
    // Warm-up is best-effort: the scenario reports real failures.
  } finally {
    await context.close().catch(() => {});
  }
}

/** Exercise the real CSS and touch controls against just the asset-free demo. */
async function checkPhoneLayout(browser, url, isRuntimeData) {
  const context = await browser.newContext({
    viewport: { width: 360, height: 800 }, hasTouch: true, isMobile: true,
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  page.setDefaultTimeout(STEP_TIMEOUT);
  await page.route(isRuntimeData, route => route.fulfill({ status: 404, json: {} }));
  await page.addInitScript(() => localStorage.setItem("wa2web.textSpeed", "0"));
  const tap = selector => page.locator(selector).tap();
  async function checkWidth(name) {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    if (overflow > 1) throw new Error(name + " overflowed by " + overflow + "px");
  }
  async function checkDock() {
    const problem = await page.evaluate(() => {
      const buttons = [...document.querySelectorAll(".hud-btns > button")].filter(b => b.offsetWidth);
      const plate = document.querySelector("#textplate").getBoundingClientRect();
      for (const b of buttons) {
        const r = b.getBoundingClientRect();
        if (r.width < 44 || r.height < 44 || r.left < 0 || r.right > innerWidth + 1 ||
            r.bottom > innerHeight + 1 || r.top < plate.bottom - 1 || b.scrollWidth > b.clientWidth + 1) {
          return b.textContent + " at " + JSON.stringify(r);
        }
      }
      return buttons.length < 6 ? "missing actions" : "";
    });
    if (problem) throw new Error("Clipped or undersized reader controls: " + problem);
  }
  try {
    await page.goto(url);
    await page.locator(".title").waitFor();
    for (const lang of ["ja", "zh-CN", "en"]) {
      await page.selectOption("#uilang-corner", lang);
      await checkWidth("Title " + lang);
      if (lang !== "en") {
        await tap('[data-m="read"]');
        await readLine(page);
        await checkDock();
        await tap(".hud-expand");
        await tap('[data-act="title"]');
      }
    }
    await tap('[data-m="read"]');
    const line = await readLine(page);
    await checkDock();
    await tap(".hud-expand");
    if (!await page.locator('.hud-more [data-quick="save"]').isVisible() ||
        !await page.locator('.hud-more [data-quick="load"]').isVisible()) {
      throw new Error("Compact More menu is missing Quick save / Quick load");
    }
    await page.setViewportSize({ width: 740, height: 360 });
    await checkDock();
    await tap('.hud-more [data-act="guide"]');
    await checkWidth("Guide");
    await tap("[data-screen-return]");
    await page.setViewportSize({ width: 320, height: 640 });
    await checkDock();
    await tap('[data-act="settings"]');
    for (const button of await page.locator(".settings-nav button").all()) {
      await button.tap();
      const targetId = await button.getAttribute("aria-controls");
      if (!await page.locator(`#${targetId}`).isVisible()) {
        throw new Error(`Settings panel ${targetId} stayed hidden`);
      }
      await checkWidth("Settings " + await button.textContent());
    }
    await tap('[aria-controls="settings-reading"]');
    await page.locator("#opacity").fill("80");
    if (await page.locator("#opacity-val").innerText() !== "80%") throw new Error("Stale opacity preview");
    await tap("[data-screen-return]");
    if (await readLine(page) !== line) throw new Error("Menu advanced the story");
    const opacity = await page.locator("#textplate").evaluate(el => getComputedStyle(el, "::before").opacity);
    if (opacity !== "0.8") throw new Error("Unexpected backing opacity " + opacity);
    await tap('[data-act="saves"]');
    await checkWidth("Saves");
    await tap('[data-slot-page="9"]');
    await page.locator('[data-save="99"]').waitFor();
    await tap("[data-save-tools]");
    if (!await page.locator("#save-tools").evaluate(el => {
      const r = el.getBoundingClientRect();
      return document.activeElement === el && r.top >= 0 && r.bottom <= innerHeight;
    })) throw new Error("Backup shortcut missed its target");
    if (!await page.locator(".screen-nav").evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.top >= -1 && r.top <= 1 && r.bottom > 0;
    })) throw new Error("Sticky .screen-nav drifted off top after scroll");
    await tap("[data-screen-return]");
    await tap(".hud-expand");
    await tap('[data-act="hide"]');
    await page.locator(".hud-btns").waitFor({ state: "hidden" });
    await tap("#stage");
    await checkDock();
    if (await readLine(page) !== line) throw new Error("Reveal advanced the story");
    if (errors.length) throw new Error(errors.join("\n"));
    pass("phone layout", "touch, rotation, compact HUD, settings preview, saves, hide/reveal");
  } finally {
    await context.close();
  }
}

async function run(url) {
  if (!existsSync(CHROME)) {
    throw new Error(
      `Chromium not found at ${CHROME}. Set WA2_CHROME to a compatible chrome/headless_shell binary.`,
    );
  }

  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  await warmUp(browser, url);
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  const failedRequests = [];
  let blockedData = 0;

  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    // The intentionally blocked data routes produce a browser 404 line;
    // everything else is a real console error.
    const text = msg.text();
    if (/Failed to load resource/i.test(text) && /\b404\b/.test(text)) return;
    consoleErrors.push(text);
  });
  page.on("requestfailed", (req) => {
    const reason = req.failure()?.errorText ?? "unknown";
    failedRequests.push(`${req.method()} ${req.url()} (${reason})`);
  });

  // Deterministically use the built-in demo: no game data from a stale
  // web/public/data copy and no external pack. The app falls back to the
  // demo when data is unavailable, which is the path under test.
  // `/@fs/` is Vite's dev-server source path: the committed
  // data/sys-slots.json import must still load or the app cannot boot.
  const isRuntimeData = (url) =>
    !url.pathname.startsWith("/@fs/") && url.pathname.includes("/data/");
  await page.route(isRuntimeData, (route) => {
    blockedData += 1;
    return route.fulfill({
      status: 404,
      contentType: "application/json",
      body: "{}",
    });
  });

  // Instant text and no auto-advance make line stepping deterministic.
  await page.addInitScript(() => {
    try {
      localStorage.setItem("wa2web.textSpeed", "0");
      localStorage.setItem("wa2web.autoDelay", "0");
    } catch {
      /* about:blank has no storage; the app origin gets a fresh document */
    }
  });

  try {
    // --- title -----------------------------------------------------------
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: BOOT_TIMEOUT });
    const title = await page.title();
    if (!/WHITE ALBUM 2/i.test(title)) throw new Error(`unexpected document.title: ${title}`);
    await page.locator(".title-logo h1").waitFor({ state: "visible", timeout: STEP_TIMEOUT });
    pass("title screen", title);

    // --- extras (galleries are locked without a profile, but must render) -
    await page.getByRole("button", { name: "Extras" }).click();
    await page.locator(".extras-tabs").waitFor({ state: "visible", timeout: STEP_TIMEOUT });
    for (const tab of [/CG gallery/, /Music/, /Scenes/]) {
      await page.getByRole("tab", { name: tab }).click();
      await page.locator("#extras-panel").waitFor({ state: "visible", timeout: STEP_TIMEOUT });
    }
    await page.locator("[data-screen-return]").click();
    await page.locator(".title-logo h1").waitFor({ state: "visible", timeout: STEP_TIMEOUT });
    pass("extras screen", "CG / Music / Scenes tabs render");

    // --- start the demo --------------------------------------------------
    await page.getByRole("button", { name: /Start demo/ }).click();
    await page.locator("#reader").waitFor({ state: "visible", timeout: STEP_TIMEOUT });
    const first = await readLine(page);
    if (/Loading voice/.test(first)) throw new Error("demo line is stuck loading voice");
    pass("demo reader", first);

    // --- advance 3 lines (line 1 -> line 4) ------------------------------
    const seen = [first];
    for (let i = 0; i < 3; i++) {
      await page.locator("#stage").click();
      await page.waitForTimeout(120);
      const next = await readLine(page);
      if (next === seen[seen.length - 1]) {
        throw new Error(`click ${i + 1} did not advance past: ${next}`);
      }
      seen.push(next);
    }
    const savedLine = seen[seen.length - 1];
    pass("advance", `${seen.length} lines stepped; at "${savedLine}"`);

    // --- save a named slot (page 1 slot 01 + page 2 slot 11) -------------
    await page.locator('.reader [data-act="saves"]').click();
    await page.getByRole("heading", { name: "Save / Load" }).waitFor({ timeout: STEP_TIMEOUT });
    await page.locator('[data-save="0"]').click();
    await page.getByText("Saved to slot.").waitFor({ timeout: STEP_TIMEOUT });
    const slotRow = page.locator(".slots > li").filter({ hasText: "Haruki" }).first();
    await slotRow.waitFor({ timeout: STEP_TIMEOUT });
    pass("save slot", (await slotRow.innerText()).replace(/\s+/g, " ").trim());

    await page.locator('[data-slot-page="1"]').click();
    await page.locator('[data-save="10"]').click();
    await page.locator('[data-load="10"]').waitFor({ timeout: STEP_TIMEOUT });
    await page.locator('[data-slot-page="0"]').click();
    pass("save slot page 2", "saved slot 11 on page 2");

    // --- export full backup, clear browser storage, re-import ------------
    await page.evaluate(() => {
      localStorage.setItem("wa2web.fontSize", "23");
      localStorage.setItem("wa2web.uiLang", "ja");
      localStorage.setItem("wa2web.cc", "0");
      const slot = JSON.parse(localStorage.getItem("wa2web.demo.slot.0"));
      const imports = ["fuzzy", "choice"].map(confidence => ({
        ...slot, native: { script: slot.position.script, confidence },
      }));
      localStorage.setItem("wa2web.demo.native.imports", JSON.stringify(imports));
    });
    const [dl] = await Promise.all([
      page.waitForEvent("download", { timeout: STEP_TIMEOUT }),
      page.locator("[data-backup-exp]").click(),
    ]);
    const backupFile = await dl.path();
    if (!backupFile) throw new Error("full backup download produced no file");
    if (!/^wa2web-backup-.*\.json$/.test(dl.suggestedFilename())) {
      throw new Error(`unexpected backup filename: ${dl.suggestedFilename()}`);
    }
    pass("export full backup", dl.suggestedFilename());

    // Wipe browser storage and reload to simulate a brand-new browser/device.
    await page.evaluate(() => localStorage.clear());
    await page.reload({ waitUntil: "domcontentloaded", timeout: BOOT_TIMEOUT });
    await page.locator(".title-logo h1").waitFor({ state: "visible", timeout: STEP_TIMEOUT });
    await page.waitForLoadState("networkidle");
    await page.getByRole("button", { name: "Save / Load" }).click();
    await page.getByRole("heading", { name: "Save / Load" }).waitFor({ timeout: STEP_TIMEOUT });
    await page.locator("[data-imp]").setInputFiles(backupFile);
    await page.getByText(/完全バックアップを復元しました/).waitFor({ timeout: STEP_TIMEOUT });
    await page.getByRole("heading", { name: "セーブ / ロード" }).waitFor({ timeout: STEP_TIMEOUT });
    await page.getByText(/あいまい一致/).waitFor({ timeout: STEP_TIMEOUT });
    await page.getByText(/選択肢で一致/).waitFor({ timeout: STEP_TIMEOUT });
    if (await page.title() !== "セーブ / ロード — WHITE ALBUM 2 Web Port"
        || await page.locator("html").getAttribute("lang") !== "ja") {
      throw new Error("backup restore did not immediately localize the document title and language");
    }
    // Restoring a backup must keep the player on Save / Load, not yank them into the reader.
    if ((await page.locator("#reader").count()) > 0) {
      throw new Error("importing full backup unexpectedly navigated into the reader");
    }
    const restoredPrefs = await page.evaluate(() => ({
      fontSize: localStorage.getItem("wa2web.fontSize"),
      cc: localStorage.getItem("wa2web.cc"),
      uiLang: localStorage.getItem("wa2web.uiLang"),
    }));
    if (restoredPrefs.fontSize !== "23" || restoredPrefs.cc !== "0" || restoredPrefs.uiLang !== "ja") {
      throw new Error(`settings were not restored from full backup: ${JSON.stringify(restoredPrefs)}`);
    }
    await slotRow.waitFor({ timeout: STEP_TIMEOUT });
    await page.locator('[data-slot-page="1"]').click();
    await page.locator('[data-load="10"]').waitFor({ timeout: STEP_TIMEOUT });
    await page.locator('[data-slot-page="0"]').click();
    pass("import full backup", "restored multi-page slots + settings without leaving Save / Load");

    await page.locator('[data-load="0"]').click();
    await page.locator("#reader").waitFor({ state: "visible", timeout: STEP_TIMEOUT });
    const restored = await readLine(page);
    if (restored !== savedLine) {
      throw new Error(`loaded line differs\n  saved:    ${savedLine}\n  restored: ${restored}`);
    }
    pass("load slot", restored);

    // Simulate an existing run without a translation preference. A UI
    // change must keep both the story language and the saved event.
    const files = new Map([
      ["translations/index.json", { version: 1, translations: [{ id: "mao" }, { id: "jp" }] }],
    ]);
    for (const id of ["mao", "jp"]) {
      const prefix = id === "mao" ? "" : "translations/jp/";
      files.set(prefix + "scripts/index.json", ["1001"]);
      files.set(prefix + "flow.json", { version: 1, nodes: [] });
      files.set(prefix + "scripts/1001.json", {
        script: "1001", tokens: 2, warnings: [],
        events: [0, 1].map(n => ({ t: "narrate", text: id + n })),
      });
    }
    await page.route(isRuntimeData, route => {
      const file = new URL(route.request().url()).pathname.split("/data/").pop();
      return files.has(file) ? route.fulfill({ json: files.get(file) }) : route.fallback();
    });
    await page.route("**/assets/manifest.json", route => route.fulfill({ status: 404, json: {} }));
    for (const [from, to, story] of [["en", "ja", "mao"], ["ja", "en", "jp"]]) {
      await page.evaluate(lang => {
        localStorage.clear();
        localStorage.setItem("wa2web.uiLang", lang);
      }, from);
      const shortcut = new URL(url);
      shortcut.searchParams.set("screen", "read");
      await page.goto(shortcut.href);
      if (await readLine(page) !== story + "0") throw new Error("incorrect initial translation");
      await page.locator("#stage").click();
      await page.locator("#textbox").getByText(story + "1").waitFor({ timeout: STEP_TIMEOUT });
      // Let optional pack requests finish before navigating away, so the
      // diagnostics still catch real failures without racing the next page.
      await page.waitForLoadState("networkidle");
      await page.goto(url);
      await page.selectOption("#uilang-corner", to);
      await page.waitForLoadState("networkidle");
      await page.reload();
      const resume = page.locator('[data-m="read"]');
      const chapter = to === "ja" ? "序章" : "Introductory";
      if (!(await resume.innerText()).includes(chapter)) throw new Error("unlocalized Continue label");
      await resume.click();
      if (await readLine(page) !== story + "1") throw new Error("UI change switched story or position");
      await page.waitForLoadState("networkidle");
    }
    pass("interface language", "Continue retains the default and Japanese stories after reload");

    // No proprietary fixture needed. A sparse pack can supply the logo,
    // dock and a scene while the dialogue backing remains CSS-only.
    files.set("bnr.json", { version: 2, recs: {
      "1001": [
        { ev: 0, layer: "bak", stems: ["123456"], conf: "high" },
        { ev: 1, layer: "grp", stems: ["234567"], conf: "high" },
      ],
    } });
    await page.route("**/assets/manifest.json", route => route.fulfill({ json: {
      version: 1, images: {
        "t0011.tga": "mock.svg", "sys_00010.tga": "mock.svg", "sys_00000.tga": "mock.svg", "b123456.tga": "mock.svg",
        "v234567.tga": "event.svg",
      },
    } }));
    await page.route("**/assets/{mock,event}.svg", route => route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="9"><rect width="16" height="9" fill="teal"/></svg>',
    }));
    // Make the partial-pack check self-contained (do not rely on autosave
    // state left behind by the interface-language check above).
    await page.evaluate(() => {
      localStorage.clear();
      localStorage.setItem("wa2web.translation", "mao");
      localStorage.setItem("wa2web.translationPicked", "1");
    });
    await page.goto(url);
    await page.locator("#app.has-logo.has-dock .title").waitFor();
    await page.waitForFunction(() => {
      const s = document.getElementById("app").style;
      return s.getPropertyValue("--art-logo").includes("mock.svg")
        && s.getPropertyValue("--art-dock").includes("mock.svg")
        && s.getPropertyValue("--art-frost").includes("mock.svg");
    });
    await page.locator('[data-m="new"]').click();
    await readLine(page);
    await page.locator("#stage").click();
    await page.locator("#textbox").getByText("mao1").waitFor({ timeout: STEP_TIMEOUT });
    await page.locator('[data-act="saves"]').click();
    await page.waitForFunction(() => document.querySelector('.slot-thumb[src$="event.svg"]')?.naturalWidth === 16);
    pass("partial pack", "optional interface art and auto-save thumbnail");

    // Keep an in-memory run usable when the browser refuses save writes.
    // Exercise wrapping and rotation with real typewriter timing in the same run.
    await page.evaluate(() => localStorage.clear());
    files.delete("translations/index.json");
    const opening = "The train pulled away from the snowy platform. ".repeat(3).trim();
    files.get("scripts/1001.json").events[0].text = opening;
    await page.addInitScript(() => {
      const store = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (key.endsWith(".autosave")) throw new DOMException("Full", "QuotaExceededError");
        return store.call(this, key, key === "wa2web.textSpeed" ? "5" : value);
      };
      localStorage.setItem("wa2web.textSpeed", "5");
    });
    await page.goto(url);
    await page.locator('[data-m="new"]').click();
    await page.locator("#textbox[data-typing]").waitFor();
    const center = await page.evaluate(() => {
      const rect = id => document.getElementById(id).getBoundingClientRect();
      const a = rect("textbox"), b = rect("textplate");
      return Math.abs(a.top + a.bottom - b.top - b.bottom);
    });
    if (center > 2) throw new Error("Desktop dialogue is off center");
    await page.setViewportSize({ width: 360, height: 800 });
    const typingHeight = await page.locator("#textbox").evaluate(el => el.clientHeight);
    if (await page.locator("#textplate").evaluate(el => getComputedStyle(el, "::before").backgroundImage.includes("url("))) {
      throw new Error("Portrait is stretching the landscape artwork");
    }
    await page.locator("#stage").click();
    if (await readLine(page) !== opening ||
        Math.abs(await page.locator("#textbox").evaluate(el => el.clientHeight) - typingHeight) > 1) {
      throw new Error("Dialogue jumped on completion after rotation");
    }
    await page.locator("#stage").click();
    await page.locator("#textbox[data-typing]").waitFor();
    await page.locator("#stage").click();
    if (await readLine(page) !== "mao1") throw new Error("Could not reach second line");
    await page.locator(".hud-expand").click();
    await page.locator('[data-act="title"]').click();
    await page.locator('[data-m="read"]').waitFor();
    page.once("dialog", dialog => dialog.accept());
    await page.locator('[data-m="new"]').click();
    await page.locator("#textbox[data-typing]").waitFor();
    await page.locator("#stage").click();
    if (await readLine(page) !== opening) throw new Error("New game resumed the previous run");
    pass("new game", "blocked autosave, centered typewriter, portrait rotation and restart");

    await checkPhoneLayout(browser, url, isRuntimeData);

    // --- diagnostics -----------------------------------------------------
    if (pageErrors.length > 0) {
      throw new Error(`page errors:\n  ${pageErrors.join("\n  ")}`);
    }
    pass("no page errors");
    if (consoleErrors.length > 0) {
      throw new Error(`console errors:\n  ${consoleErrors.join("\n  ")}`);
    }
    pass("no console errors");
    if (blockedData === 0) {
      throw new Error("demo path was not exercised: no data request was blocked");
    }
    // The blocked data routes are answered with 404, so they are not
    // request failures; any genuinely failed request is a real failure.
    if (failedRequests.length > 0) {
      throw new Error(`failed requests:\n  ${failedRequests.join("\n  ")}`);
    }
    pass("no failed requests", `${blockedData} data request(s) intentionally 404`);
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

let vite = null;
let failure = null;
try {
  if (!EXTERNAL_URL) {
    const started = await startVite();
    vite = started.child;
    pass("vite ready", started.url);
    await run(started.url);
  } else {
    pass("using WA2_SMOKE_URL", EXTERNAL_URL);
    await run(EXTERNAL_URL);
  }
} catch (err) {
  failure = err;
  fail("smoke", err);
} finally {
  killTree(vite);
  printReport();
  if (failure && viteLog) {
    console.error(`\n--- vite output (tail) ---\n${viteLog.slice(-3000)}`);
  }
}
if (failure) {
  console.error("\nSmoke test failed.");
  process.exitCode = 1;
} else {
  console.log("\nSmoke test passed.");
}
