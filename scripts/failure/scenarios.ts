// The four faults of SPEC section 10. Each one waits for ctx.faultAt, injects the fault, heals it, and writes its
// timestamps and measurements into ctx.ev. Only containers named collab-backend-* are ever touched (docker.ts).
import * as dk from "./docker.js";
import { sleep } from "./docker.js";
import type { Ctx } from "./run.js";

type Scenario = (ctx: Ctx) => Promise<void>;

/** Poll HAProxy: first moment a server that was UP is no longer UP, and the moment `want` servers are UP again. */
function watchLb(ctx: Ctx, want: number) {
  const w = { stop: false, downAt: 0, downName: "", upAgainAt: 0 };
  const initial = new Set<string>();
  void (async () => {
    while (!w.stop) {
      try {
        const s = await dk.haproxyServers();
        if (initial.size === 0) Object.entries(s).forEach(([k, v]) => v.startsWith("UP") && initial.add(k));
        if (!w.downAt && [...initial].some((k) => !(s[k] ?? "").startsWith("UP"))) { w.downAt = Date.now(); w.downName = [...initial].find((k) => !(s[k] ?? "").startsWith("UP")) ?? ""; }
        if (w.downAt && !w.upAgainAt && ctx.ev.replace_at && dk.upCount(s) >= want) w.upAgainAt = Date.now();
      } catch { /* stats not ready */ }
      await sleep(100);
    }
  })();
  return w;
}

export const gatewayKill: Scenario = async (ctx) => {
  const hash = ctx.lbMode === "hash";
  await ctx.waitUntil(ctx.faultAt - 4000);
  if (hash) ctx.ev.placement_before = await ctx.placement();
  await ctx.waitUntil(ctx.faultAt);
  // the gateway holding the most connections
  const counts = ctx.connectionsPerGateway();
  const [victimId] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  const gws = await dk.gateways();
  const victim = gws.find((g) => g.id === victimId);
  if (!victim) throw new Error(`no container for gateway id ${victimId}`);
  Object.assign(ctx.ev, { victim: victim.name, victim_id: victimId, victim_connections: counts[victimId], connections_before: counts });
  const lb = watchLb(ctx, ctx.N);
  ctx.ev.kill_at = Date.now();
  await dk.kill(victim.name); // SIGKILL: no flush, no close frame
  ctx.ev.kill_returned_at = Date.now();
  if (hash) { await ctx.waitUntil((ctx.ev.kill_at as number) + 8000); ctx.ev.placement_during = await ctx.placement(); }
  await ctx.waitUntil((ctx.ev.kill_at as number) + 15_000);
  ctx.ev.replace_at = Date.now();
  await dk.compose("start", "gateway"); // same service, scale restored
  ctx.ev.replace_returned_at = Date.now();
  for (let i = 0; i < 100 && !lb.upAgainAt; i++) await sleep(100);
  if (hash) { await sleep(1500); ctx.ev.placement_after = await ctx.placement(); }
  lb.stop = true;
  Object.assign(ctx.ev, { lb_down_detect_ms: lb.downAt ? lb.downAt - (ctx.ev.kill_at as number) : null, lb_up_again_ms: lb.upAgainAt ? lb.upAgainAt - (ctx.ev.replace_at as number) : null, lb_down_server: lb.downName });
};

export const redisRestart: Scenario = async (ctx) => {
  await ctx.waitUntil(ctx.faultAt);
  ctx.ev.fault_at = Date.now();
  await dk.restart(`${dk.PROJECT}-redis-1`); // stop (SIGTERM) + start, a few seconds without a bus
  ctx.ev.restart_returned_at = Date.now();
  ctx.ev.fault_ms = (ctx.ev.restart_returned_at as number) - (ctx.ev.fault_at as number);
};

export const pgPartition: Scenario = async (ctx) => {
  const pg = `${dk.PROJECT}-postgres-1`;
  const info = await dk.netInfo(pg);
  if (!info) throw new Error("postgres is not on the project network");
  await ctx.waitUntil(ctx.faultAt);
  ctx.ev.fault_at = Date.now();
  await dk.netDisconnect(pg);
  try {
    // a document nobody has open: its room has to be loaded from Postgres, which is unreachable
    await ctx.waitUntil(ctx.faultAt + 3000);
    ctx.ev.fresh_room_connect_at = Date.now();
    ctx.startFreshRoomClient();
    await ctx.waitUntil(ctx.faultAt + 10_000);
  } finally {
    // `heal_start_at` is taken BEFORE the docker call: a retrying client can get its answer while `network connect` is still returning.
    ctx.ev.heal_start_at = Date.now();
    await dk.netConnect(pg, info);
    ctx.ev.heal_at = Date.now();
  }
  ctx.ev.fault_ms = (ctx.ev.heal_start_at as number) - (ctx.ev.fault_at as number);
};

export const scenarios: Record<string, Scenario> = {
  "gateway-kill": gatewayKill,
  "gateway-kill-hash": gatewayKill, // same fault, the harness requires LB mode hash and takes placement probes
  "redis-restart": redisRestart,
  "pg-partition": pgPartition,
};
