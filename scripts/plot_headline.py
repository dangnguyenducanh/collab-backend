"""results/capacity.csv -> results/capacity_headline.png: sustained editors (p99 <= 200 ms) for 1, 2 and 4 gateways,
round robin (baseline, E1/E2) against hash routing (final, E5), one panel per ladder; bar = median of the runs, whiskers = min-max,
dots = single runs. For 1 gateway ladder A the longest ladder is used (the 8-step ladder ended before its knee).
Usage: PYTHONNOUSERSITE=1 ~/miniconda3/envs/swecy/bin/python scripts/plot_headline.py"""
import csv
import statistics as st
from collections import defaultdict

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

rows = list(csv.DictReader(open("results/capacity.csv")))
runs = defaultdict(list)
for r in rows:
    runs[r["run"]].append(r)
# (config, ladder, gateways) -> {ladder length: [sustained per run]}
data = defaultdict(lambda: defaultdict(list))
for run, rs in runs.items():
    r = rs[0]
    ok = (r["config"] == "final" and run.startswith("e5")) or (r["config"] == "baseline" and run.startswith(("e1-", "e2-")))
    if ok and r["sustained_editors"]:
        data[(r["config"], r["ladder"], int(r["gateways"]))][len(rs)].append(float(r["sustained_editors"]))
pick = {k: v[max(v)] for k, v in data.items()}

fig, axes = plt.subplots(1, 2, figsize=(10.5, 4.4), sharey=False)
cols = {"baseline": "#9ecae1", "final": "#d95f02"}
labels = {"baseline": "round robin (baseline)", "final": "hash routing (final)"}
for ax, lad in zip(axes, ("A", "B")):
    for i, cfg in enumerate(("baseline", "final")):
        for j, n in enumerate((1, 2, 4)):
            v = pick.get((cfg, lad, n))
            if not v:
                continue
            x = j + (i - 0.5) * 0.38
            ax.bar(x, st.median(v), 0.34, color=cols[cfg], label=labels[cfg] if j == 0 else None)
            ax.vlines(x, min(v), max(v), color="k", lw=1.2)
            ax.plot([x] * len(v), v, "k.", ms=4)
            ax.text(x, st.median(v) + 12, f"{st.median(v):.0f}", ha="center", fontsize=8)
    ax.set_xticks(range(3), ["1 gateway", "2 gateways", "4 gateways"])
    ax.set_ylabel("sustained editors (step p99 <= 200 ms)")
    ax.set_title("ladder A: 50 documents" if lad == "A" else "ladder B: 5 editors per document", fontsize=10)
    ax.grid(axis="y", alpha=0.3)
    ax.legend(fontsize=8, loc="upper left")
fig.suptitle("collab-backend capacity on one shared 3-core host, k6 on the same host (bar = median of 3 runs, whisker = min-max)", fontsize=9)
fig.tight_layout()
fig.savefig("results/capacity_headline.png", dpi=130)
print("wrote results/capacity_headline.png")
