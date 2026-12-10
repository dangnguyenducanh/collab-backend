"""results/capacity.csv -> results/capacity_p99.png (SPEC 13 key plot).
Usage: PYTHONNOUSERSITE=1 ~/miniconda3/envs/swecy/bin/python scripts/plot_capacity.py [--config baseline] [--out results/capacity_p99.png]
Top row: step p99 sync latency (ms, log) against concurrent editors, one line per gateway count = median of the runs
(band = min-max), dashed line at 200 ms; hollow marker = most of the runs invalid at that step. Bottom row: mean
gateway CPU as % of its 0.4 vCPU quota. One column per ladder (A: 50 documents, B: 5 editors per document)."""
import argparse
import csv
import statistics as st
from collections import defaultdict

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

ap = argparse.ArgumentParser()
ap.add_argument("--config", default="baseline")
ap.add_argument("--prefix", default="e1,e2", help="run-id prefixes to plot (the calibration and smoke runs are left out)")
ap.add_argument("--csv", default="results/capacity.csv")
ap.add_argument("--out", default="results/capacity_p99.png")
a = ap.parse_args()

rows = [r for r in csv.DictReader(open(a.csv)) if r["config"] == a.config and r["run"].startswith(tuple(a.prefix.split(",")))]
if not rows:
    raise SystemExit(f"no rows for config {a.config}")
f = lambda r, k: float(r[k]) if r.get(k) not in (None, "") else None
ladders = sorted({r["ladder"] for r in rows})
fig, axes = plt.subplots(2, len(ladders), figsize=(6.2 * len(ladders), 7.2), squeeze=False, sharex="col")
colors = {"1": "#1b9e77", "2": "#d95f02", "4": "#7570b3"}
for c, lad in enumerate(ladders):
    for g in sorted({r["gateways"] for r in rows if r["ladder"] == lad}, key=int):
        sel = [r for r in rows if r["ladder"] == lad and r["gateways"] == g]
        by = defaultdict(list)
        for r in sel:
            by[int(r["editors"])].append(r)
        xs = sorted(by)
        runs = len({r["run"] for r in sel})
        for ax_i, key, log in ((0, "sync_p99_ms", True), (1, "gw_cpu_pct_of_quota", False)):
            ax = axes[ax_i][c]
            pts = [(x, [f(r, key) for r in by[x] if f(r, key) is not None], sum(r["step_valid"].lower() == "true" and r["run_valid"].lower() == "true" for r in by[x]) * 2 > len(by[x])) for x in xs]
            pts = [p for p in pts if p[1]]
            if not pts:
                continue
            ax.fill_between([p[0] for p in pts], [min(p[1]) for p in pts], [max(p[1]) for p in pts], color=colors[g], alpha=0.15, lw=0)
            ax.plot([p[0] for p in pts], [st.median(p[1]) for p in pts], "-", color=colors[g], lw=1.4, label=f"{g} gateway{'s' if g != '1' else ''} ({runs} run{'s' if runs != 1 else ''})")
            for x, v, ok in pts:
                ax.plot(x, st.median(v), "o", ms=5, mfc=colors[g] if ok else "white", mec=colors[g])
    top, bot = axes[0][c], axes[1][c]
    top.axhline(200, ls="--", color="k", lw=0.9)
    top.text(top.get_xlim()[0], 200, " 200 ms threshold", va="bottom", fontsize=8)
    top.set_yscale("log")
    top.set_ylabel("sync latency p99 (ms, end to end, k6)")
    top.set_title(f"ladder {lad}: " + ("50 documents, editors per document grow" if lad == "A" else "5 editors per document, documents grow"), fontsize=10)
    top.legend(fontsize=8, loc="upper left")
    top.grid(alpha=0.3, which="both")
    bot.axhline(100, ls=":", color="gray", lw=0.9)
    bot.set_ylabel("gateway CPU (% of 0.4 vCPU quota)")
    bot.set_xlabel("concurrent editors")
    bot.grid(alpha=0.3)
fig.suptitle(f"collab-backend capacity, config '{a.config}' (one shared 3-core host, k6 on the same host; hollow = invalid step)", fontsize=10)
fig.tight_layout()
fig.savefig(a.out, dpi=130)
print("wrote", a.out)
