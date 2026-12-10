// Docker, HAProxy and Prometheus access for the failure harness. Only containers of this project are touched.
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const PROJECT = "collab-backend";
export const NET = `${PROJECT}_default`;
export const STATS = "http://127.0.0.1:18747/stats;csv";
export const PROM = process.env.PROM_URL ?? "http://127.0.0.1:18744";
const run = promisify(execFile);

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ours = (n: string) => { if (!n.startsWith(`${PROJECT}-`)) throw new Error(`refusing to touch container ${n}`); return n; };

export async function docker(...args: string[]): Promise<string> {
  const { stdout } = await run("docker", args, { cwd: ROOT, maxBuffer: 1 << 24 });
  return stdout.trim();
}
/** `docker compose -p collab-backend <args>`; the .env of the repo supplies the secrets that the file needs to parse. */
export async function compose(...args: string[]): Promise<string> {
  const { stdout } = await run("docker", ["compose", "-p", PROJECT, ...args], { cwd: ROOT, maxBuffer: 1 << 24 });
  return stdout.trim();
}
export const kill = (name: string) => docker("kill", ours(name));
export const restart = (name: string) => docker("restart", ours(name));
export const start = (name: string) => docker("start", ours(name));

export interface Gw { id: string; name: string; running: boolean }
/** Gateway containers (running or not); `id` is the 12-character id that the gateway reports as its gatewayId (its hostname). */
export async function gateways(): Promise<Gw[]> {
  const out = await docker("ps", "-a", "--no-trunc=false", "--filter", `name=${PROJECT}-gateway-`, "--format", "{{.ID}} {{.Names}} {{.State}}");
  return out.split("\n").filter(Boolean).map((l) => { const [id, name, state] = l.split(" "); return { id, name, running: state === "running" }; }).sort((a, b) => a.name.localeCompare(b.name));
}

export interface Inspect { running: boolean; restarts: number; startedAt: string; exitCode: number }
export async function inspect(name: string): Promise<Inspect> {
  const [run_, rc, st, ec] = (await docker("inspect", "-f", "{{.State.Running}}|{{.RestartCount}}|{{.State.StartedAt}}|{{.State.ExitCode}}", ours(name))).split("|");
  return { running: run_ === "true", restarts: Number(rc), startedAt: st, exitCode: Number(ec) };
}

export async function lbMode(): Promise<string> {
  const out = await docker("inspect", "-f", '{{range .Mounts}}{{.Source}}{{"\\n"}}{{end}}', `${PROJECT}-haproxy-1`);
  return /haproxy\/(rr|hash)\.cfg/.exec(out)?.[1] ?? "unknown";
}

/** Servers of the `gw` backend as HAProxy sees them: name -> status text ("UP", "UP 2/3", "DOWN", "MAINT (resolution)"). */
export async function haproxyServers(): Promise<Record<string, string>> {
  const csv = await (await fetch(STATS)).text();
  const out: Record<string, string> = {};
  for (const l of csv.split("\n")) {
    const f = l.split(",");
    if (f[0] === "gw" && /^gw\d+$/.test(f[1] ?? "")) out[f[1]] = f[17] ?? "";
  }
  return out;
}
export const upCount = (s: Record<string, string>) => Object.values(s).filter((v) => v.startsWith("UP")).length;

export async function promQuery(q: string, atSec?: number): Promise<number | null> {
  try {
    const r = await fetch(`${PROM}/api/v1/query?query=${encodeURIComponent(q)}${atSec ? `&time=${atSec}` : ""}`);
    const j = (await r.json()) as { data: { result: Array<{ value: [number, string] }> } };
    const v = j.data.result[0]?.value[1];
    return v === undefined || v === "NaN" ? null : Number(v);
  } catch { return null; }
}

/** Network aliases and IP of a container on the project network (needed to put it back after `network disconnect`). */
export async function netInfo(name: string): Promise<{ aliases: string[]; ip: string } | null> {
  try {
    const j = JSON.parse(await docker("inspect", "-f", `{{json (index .NetworkSettings.Networks "${NET}")}}`, ours(name)));
    return j ? { aliases: j.Aliases ?? [], ip: j.IPAddress ?? "" } : null;
  } catch { return null; }
}
export async function netConnect(name: string, info: { aliases: string[]; ip: string }) {
  const al = info.aliases.flatMap((a) => ["--alias", a]);
  try { await docker("network", "connect", ...al, "--ip", info.ip, NET, ours(name)); }
  catch { await docker("network", "connect", ...al, NET, ours(name)); } // the address may have been handed out meanwhile
}
export const netDisconnect = (name: string) => docker("network", "disconnect", NET, ours(name));
