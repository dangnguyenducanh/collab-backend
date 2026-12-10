import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Gateway } from "../../src/server/gateway.js";
import { startGw } from "../helpers.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const chrome = process.env.CHROME_PATH
  ?? path.join(os.homedir(), ".cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell");
const haveChrome = fs.existsSync(chrome);
if (!haveChrome) console.warn(`BROWSER SMOKE SKIPPED: no Chrome at ${chrome} (set CHROME_PATH)`);

describe.skipIf(!haveChrome)("A7 browser smoke", () => {
  let gw: Gateway;
  let browser: Browser;
  beforeAll(async () => {
    execFileSync(process.execPath, [path.join(root, "scripts/build-web.mjs")], { cwd: root });
    gw = await startGw({ webDir: path.join(root, "web/dist") });
    browser = await chromium.launch({ executablePath: chrome, args: ["--no-sandbox"] });
  });
  afterAll(async () => { await browser?.close(); await gw?.stop(); });

  it("typing in one page appears in the other; both see each other online", async () => {
    const base = `http://127.0.0.1:${gw.port}/`;
    const p1 = await browser.newPage();
    await p1.goto(base);
    await p1.waitForFunction(() => location.hash.length > 10); // page 1 created a document
    const hash = new URL(p1.url()).hash;
    // The page attaches its "change" handler after it has opened the document; filling the name earlier is silently lost
    // (seen once in a full-suite run under load). Wait for the first sync before typing the name.
    await p1.waitForSelector('#status[data-state="synced"]', { timeout: 10_000 });
    await p1.fill("#name", "alice"); await p1.dispatchEvent("#name", "change");
    const p2 = await browser.newPage();
    await p2.goto(base + hash);
    await p2.waitForSelector('#status[data-state="synced"]', { timeout: 10_000 });
    await p2.fill("#name", "bob"); await p2.dispatchEvent("#name", "change");
    for (const p of [p1, p2]) await p.waitForSelector('#status[data-state="synced"]', { timeout: 10_000 });

    await p1.click(".cm-content");
    await p1.keyboard.type("hello from alice");
    await p2.waitForFunction(() => document.querySelector(".cm-content")?.textContent?.includes("hello from alice"), null, { timeout: 5000 });
    await p2.click(".cm-content");
    await p2.keyboard.type("!");
    await p1.waitForFunction(() => document.querySelector(".cm-content")?.textContent?.includes("!"), null, { timeout: 5000 });
    await p1.waitForFunction(() => (document.getElementById("users")?.textContent ?? "").includes("bob"), null, { timeout: 5000 });
    expect(await p1.textContent("#users")).toContain("alice");
    await p1.waitForFunction(() => document.getElementById("unsaved")?.textContent === "", null, { timeout: 5000 }); // everything acknowledged
    await p1.close(); await p2.close();
  });
});
