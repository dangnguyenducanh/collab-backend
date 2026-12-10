// Screenshots of the Grafana dashboard and of the Jaeger trace view, through headless Chrome (playwright-core).
// Usage: tsx scripts/screenshot.ts grafana [out.png]      -> last 5 minutes of the provisioned `collab` dashboard
//        tsx scripts/screenshot.ts jaeger <traceId> [out.png]
// CHROME_PATH overrides the browser; the Chrome headless shell cached by playwright is the default.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";

const chrome = process.env.CHROME_PATH
  ?? path.join(os.homedir(), ".cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell");
if (!fs.existsSync(chrome)) { console.error(`no Chrome at ${chrome} (set CHROME_PATH)`); process.exit(2); }

const [what, a, b] = process.argv.slice(2);
const browser = await chromium.launch({ executablePath: chrome, args: ["--no-sandbox"] });
try {
  if (what === "grafana") {
    const out = a ?? "results/grafana-dashboard.png";
    const page = await browser.newPage({ viewport: { width: 1600, height: 1250 } });
    await page.goto(`http://127.0.0.1:18745/d/collab/collab-backend?orgId=1&from=now-${process.env.RANGE ?? "5m"}&to=now&kiosk`, { waitUntil: "networkidle" });
    await page.waitForSelector(".uplot, [data-testid='data-testid Panel header'] canvas", { timeout: 20_000 });
    await page.waitForTimeout(4000); // let every panel finish its query
    await page.screenshot({ path: out });
    console.log(`wrote ${out}`);
  } else if (what === "jaeger") {
    const out = b ?? "results/trace-edit.png";
    const page = await browser.newPage({ viewport: { width: 1500, height: 700 } });
    await page.goto(`http://127.0.0.1:18746/trace/${a}`, { waitUntil: "networkidle" });
    await page.waitForTimeout(2500);
    await page.screenshot({ path: out });
    console.log(`wrote ${out}`);
  } else { console.error("usage: screenshot.ts grafana [out] | jaeger <traceId> [out]"); process.exit(2); }
} finally { await browser.close(); }
