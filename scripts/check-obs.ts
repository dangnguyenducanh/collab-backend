// C1 evidence against the running stack: N gateway targets up in Prometheus, the Grafana dashboard `collab`
// provisioned, and every panel query returning data for the last RANGE minutes (default 15). Panels that depend on
// rare events (compactions, redis errors) may legitimately be empty and are reported as such.
// Usage: tsx scripts/check-obs.ts [expected gateways] ; writes results/obs-check.json, exit 1 on a real failure.
import fs from "node:fs";

const PROM = process.env.PROM_URL ?? "http://127.0.0.1:18744";
const GRAFANA = process.env.GRAFANA_URL ?? "http://127.0.0.1:18745";
const RANGE_MIN = Number(process.env.RANGE ?? 15);
const expected = Number(process.argv[2] ?? 0);
const MAY_BE_EMPTY = new Set(["Compactions per minute", "Redis: publish errors and subscriber state", "WebSocket closes by code (per minute)"]);

const j = async (u: string) => (await fetch(u)).json() as Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const targets = (await j(`${PROM}/api/v1/targets`)).data.activeTargets as Array<{ labels: { job: string }; health: string }>;
const gwUp = targets.filter((t) => t.labels.job === "gateway" && t.health === "up").length;
const gwAll = targets.filter((t) => t.labels.job === "gateway").length;

const gr = await fetch(`${GRAFANA}/api/dashboards/uid/collab`);
const dash = gr.ok ? ((await gr.json()) as any).dashboard : null; // eslint-disable-line @typescript-eslint/no-explicit-any
const end = Math.floor(Date.now() / 1000), start = end - RANGE_MIN * 60;
const panels: Array<{ title: string; series: number; points: number; ok: boolean }> = [];
for (const p of dash?.panels ?? []) {
  let series = 0, points = 0;
  for (const t of p.targets ?? []) {
    const r = await j(`${PROM}/api/v1/query_range?query=${encodeURIComponent(t.expr)}&start=${start}&end=${end}&step=15`);
    for (const s of r.data?.result ?? []) { series++; points += s.values.length; }
  }
  panels.push({ title: p.title, series, points, ok: points > 0 || MAY_BE_EMPTY.has(p.title) });
}
const out = {
  checked: new Date().toISOString(), range_min: RANGE_MIN, gateway_targets: gwAll, gateway_targets_up: gwUp,
  dashboard_status: gr.status, dashboard_panels: panels.length, panels_with_data: panels.filter((x) => x.points > 0).length, panels,
};
fs.writeFileSync("results/obs-check.json", JSON.stringify(out, null, 1) + "\n");
const bad = [
  ...(gwUp !== gwAll || gwUp === 0 || (expected && gwUp !== expected) ? [`gateway targets up ${gwUp}/${gwAll} (expected ${expected || "all"})`] : []),
  ...(gr.status !== 200 ? [`dashboard HTTP ${gr.status}`] : []),
  ...panels.filter((x) => !x.ok).map((x) => `panel without data: ${x.title}`),
];
console.log(`gateways up ${gwUp}/${gwAll}; dashboard ${gr.status}; panels with data ${out.panels_with_data}/${panels.length}`);
if (bad.length) { console.error(bad.join("\n")); process.exit(1); }
