"""results/capacity.csv -> results/capacity_summary.md: one row per (ladder, gateways) for a config, medians over the runs.
Usage: PYTHONNOUSERSITE=1 ~/miniconda3/envs/swecy/bin/python scripts/capacity_summary.py [--config baseline] [--prefix e1,e2]
Sustained editors = last valid step below the knee with p99 <= 200 ms (SPEC 9.4), taken per run; the table gives median [min-max] over the runs.
The step columns describe the sustained step of the median run (all valid steps are in the csv)."""
import argparse, csv, statistics as st
from collections import defaultdict

ap = argparse.ArgumentParser()
ap.add_argument("--config", default="baseline")
ap.add_argument("--prefix", default="e1,e2")
ap.add_argument("--csv", default="results/capacity.csv")
ap.add_argument("--out", default="results/capacity_summary.md")
a = ap.parse_args()
pre = tuple(a.prefix.split(","))
rows = [r for r in csv.DictReader(open(a.csv)) if r["config"] == a.config and r["run"].startswith(pre)]
runs = defaultdict(list)
for r in rows:
    runs[r["run"]].append(r)
g = defaultdict(list)
for run, rs in runs.items():
    g[(rs[0]["ladder"], int(rs[0]["gateways"]))].append(rs)
fl = lambda x: float(x) if x not in ("", None) else None
out = ["| ladder | gateways | runs | sustained editors median [min-max] | knee (first p99 > 200 ms) per run | sync p50 / p99 ms at the sustained step | ack p99 ms | gateway CPU % of 0.4 vCPU | k6 CPU % | total cores | msgs/s in+out | load avg start | all runs valid |",
       "|---|---|---|---|---|---|---|---|---|---|---|---|---|"]
for (lad, n), rl in sorted(g.items()):
    sus = [fl(rs[0]["sustained_editors"]) for rs in rl]
    knees = [rs[0]["knee_editors"] or "none" for rs in rl]
    pick = []
    for rs, s in zip(rl, sus):
        pick.append(next((r for r in rs if s is not None and float(r["editors"]) == s), None))
    pk = [p for p in pick if p]
    m = lambda c: st.median([fl(p[c]) for p in pk if fl(p[c]) is not None]) if pk else float("nan")
    sv = sorted(s for s in sus if s is not None)
    loads = ', '.join('%.0f' % float(rs[0]['load_start']) for rs in rl)
    valid = all(rs[0]['run_valid'].lower() == 'true' for rs in rl)
    out.append(f"| {lad} | {n} | {len(rl)} | {st.median(sv):.0f} [{min(sv):.0f}-{max(sv):.0f}] | {', '.join(knees)} | {m('sync_p50_ms'):.0f} / {m('sync_p99_ms'):.0f} | {m('ack_p99_ms'):.0f} | "
               f"{m('gw_cpu_pct_of_quota'):.0f} | {m('k6_cpu_pct'):.0f} | {m('total_cores'):.2f} | {m('gw_msgs_in_s') + m('gw_msgs_out_s'):.0f} | "
               f"{loads} | {valid} |")
open(a.out, "w").write("\n".join(out) + "\n")
print("\n".join(out))
