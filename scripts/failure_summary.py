"""results/failure/*.json -> results/failure_summary.md (the failure table of SPEC 13) and results/failure_timeline.png.
Usage: PYTHONNOUSERSITE=1 ~/miniconda3/envs/swecy/bin/python scripts/failure_summary.py [--timeline gateway-kill-g4 --rep 1]
Every number comes from results/failure/<scenario>-g<N>.json, written by scripts/failure/run.ts. Medians with min-max over the repetitions."""
import argparse
import glob
import json
import os

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

ap = argparse.ArgumentParser()
ap.add_argument("--dir", default="results/failure")
ap.add_argument("--out", default="results/failure_summary.md")
ap.add_argument("--timeline", default="gateway-kill-g4")
ap.add_argument("--rep", type=int, default=1)
ap.add_argument("--png", default="results/failure_timeline.png")
a = ap.parse_args()

ORDER = ["gateway-kill-g2", "gateway-kill-g4", "gateway-kill-hash-g2", "gateway-kill-hash-g4", "gateway-kill-hash-g4-final", "redis-restart-g2", "pg-partition-g2"]
def cell(s, d=0):
    return "-" if not s else f"{s['median']:.{d}f} [{s['min']:.{d}f}-{s['max']:.{d}f}]"

rows = ["| scenario | gateways | LB | reps passed | acked items | missing | unacked at end | reconnect p50 / p95 / max ms | longest ack latency ms | late-delivery window ms (converge after fault) | LB marks it down ms | persist queue peak | catch-ups |", "|---|---|---|---|---|---|---|---|---|---|---|---|---|"]
data = {}
for name in ORDER:
    f = os.path.join(a.dir, name + ".json")
    if not os.path.exists(f):
        continue
    d = json.load(open(f)); data[name] = d
    s = d["summary"]
    rec = "-" if not s["reconnect_p50_ms"] else f"{cell(s['reconnect_p50_ms'])} / {cell(s['reconnect_p95_ms'])} / {cell(s['reconnect_max_ms'])}"
    rows.append(f"| {name.rsplit('-g', 1)[0] + (' (re-run, final configuration)' if name.endswith('-final') else '')} | {s['gateways']} | {s['lb_mode']} | {s['passed']}/{s['reps']} | {s['acked_items_total']} | {s['missing_total']} | {s['unacked_end_total']} | {rec} | {cell(s['longest_ack_latency_ms'])} | {cell(s['converge_after_fault_ms'])} | {cell(s['lb_down_detect_ms'])} | {cell(s['persist_queue_peak'])} | {cell(s['catchups_delta'])} |")
extra = []
if "gateway-kill-hash-g2" in data or "gateway-kill-hash-g4" in data:
    extra.append("\nConsistent hashing: documents whose gateway changed when the node died (`placement`), per repetition")
    extra.append("| scenario | rep | documents on the dead gateway | moved at kill | only the dead gateway's documents moved |")
    extra.append("|---|---|---|---|---|")
    for name in ("gateway-kill-hash-g2", "gateway-kill-hash-g4", "gateway-kill-hash-g4-final"):
        for r in data.get(name, {}).get("reps", []):
            p = r.get("placement")
            if p:
                extra.append(f"| {name} | {r['rep']} | {p['during']['on_dead']} | {p['during']['moved']} | {p['during']['only_dead_moved']} |")
if "pg-partition-g2" in data:
    extra.append("\nPostgres partition (10 s), per repetition: ack stall, the room opened on a document nobody had open")
    extra.append("| rep | partition ms | longest ack latency ms | persist queue peak | clients closed by the gateway | fresh room: closes before first sync (by code) | first sync ms after the heal started | synced before heal |")
    extra.append("|---|---|---|---|---|---|---|---|")
    for r in data["pg-partition-g2"]["reps"]:
        fr = r.get("fresh_room") or {}
        extra.append(f"| {r['rep']} | {r['events'].get('fault_ms')} | {r['longest_ack_latency_ms']} | {r['persist_queue_peak']} | {r['closes_after_fault']['total']} | {fr.get('closes_before_first_sync')} | {fr.get('first_synced_ms_after_heal_start')} | {fr.get('synced_before_heal')} |")
bf = []
bdir = os.path.join(a.dir, "before-fix")
if os.path.isdir(bdir):
    bf.append("\nBefore the room-open fix (kept as evidence; same harness, the first version of the gateway)")
    bf.append("| file | repetitions | passed | not converged | missing acknowledged items |")
    bf.append("|---|---|---|---|---|")
    for f in sorted(glob.glob(os.path.join(bdir, "*.json"))):
        d = json.load(open(f)); rs = d["reps"]
        bf.append(f"| {os.path.basename(f)} | {len(rs)} | {sum(1 for r in rs if r.get('pass'))} | {sum(1 for r in rs if r.get('converged') is False)} | {sum(r.get('missing') or 0 for r in rs)} |")
open(a.out, "w").write("\n".join(rows + extra + bf) + "\n")
print(open(a.out).read())

if a.timeline in data:
    r = next((x for x in data[a.timeline]["reps"] if x["rep"] == a.rep), None)
    if r and r.get("timeline"):
        tl = r["timeline"]
        t = [x["t"] for x in tl]
        gws = sorted({g for x in tl for g in x["conns"]})
        fig, ax = plt.subplots(3, 1, figsize=(9, 8), sharex=True)
        for g in gws:
            ax[0].plot(t, [x["conns"].get(g, 0) for x in tl], label=g)
        ax[0].set_ylabel("synced clients per gateway"); ax[0].legend(fontsize=7, ncol=2)
        ax[1].plot(t, [x["acked_ops"] for x in tl], color="#1b9e77"); ax[1].set_ylabel("acknowledged edits per second")
        ax[2].plot(t, [x["pending"] for x in tl], color="#d95f02", label="unacknowledged edits (all clients)")
        ax[2].plot(t, [x["lag_p99_ms"] for x in tl], color="#7570b3", label="delivery lag p99 (ms)")
        ax[2].set_yscale("symlog"); ax[2].legend(fontsize=7); ax[2].set_xlabel("seconds since the start of editing")
        ev = r["events"]; fault = (ev.get("kill_at") or ev.get("fault_at"))
        t0 = (fault - (r["timeline"][0]["t"] * 1000)) if fault else None
        for x in ax:
            x.axvline(r["fault_at_s"], color="k", ls="--", lw=0.8)
            if "replace_at" in ev and fault:
                x.axvline(r["fault_at_s"] + (ev["replace_at"] - fault) / 1000, color="gray", ls=":", lw=0.8)
        fig.suptitle(f"{a.timeline}, repetition {a.rep}: dashed = fault, dotted = replacement started (40 clients, 8 documents, 8 edits/s each)", fontsize=9)
        fig.tight_layout(); fig.savefig(a.png, dpi=130)
