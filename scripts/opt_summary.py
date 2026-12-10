"""E4: results/runs/e4-*.json -> results/opt/summary.json, results/opt_summary.md, results/opt_p99.png.
Usage: PYTHONNOUSERSITE=1 ~/miniconda3/envs/swecy/bin/python scripts/opt_summary.py
One row per variant (baseline, o1-5, o1-10, o1-20, o2, o3, o1o3): median [min-max] over the repetitions of the single 240 s step at a fixed
offered load. Verdict rule (SPEC 11): keep an optimization only if the median p99 sync latency improves and neither the median ack p99
(allowed +20 %) nor the ack ratio regress, and every run is valid with 0 missing acknowledged items. `separated` says whether the
variant's worst run is still better than the baseline's best run (otherwise the improvement is inside the run-to-run spread)."""
import glob
import json
import os
import statistics as st

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

ORDER = ["baseline", "o1-5", "o1-10", "o1-20", "o2", "o3", "o1o3"]
runs = {}
for f in sorted(glob.glob("results/runs/e4-*.json")):
    r = json.load(open(f))
    variant = r["config_name"].removeprefix("e4-")
    s = r["steps"][0]
    wire = None
    p = f"results/raw/{r['run']}/haproxy-bytes.json"
    if os.path.exists(p):
        w = json.load(open(p))
        wire = w["bytes_out"] / w["seconds"] if w["seconds"] else None
    runs.setdefault(variant, []).append({
        "run": r["run"], "valid": r["run_valid"], "notes": r["run_notes"] + ([] if s["step_valid"] else [s["step_notes"]]), "missing": r["audit"]["missing"] if r["audit"] else None,
        "load_start": r["load_start"], "load_end": r.get("load_end"), "editors": s["editors"], "sync_p50": s["sync_p50_ms"], "sync_p95": s["sync_p95_ms"], "sync_p99": s["sync_p99_ms"],
        "ack_p50": s["ack_p50_ms"], "ack_p99": s["ack_p99_ms"], "ack_ratio": s["ack_ratio"], "gw_cpu_pct": s["gw_cpu_pct_of_quota"], "msgs_out_s": s["gw_msgs_out_s"],
        "msgs_in_s": s["gw_msgs_in_s"], "redis_publish_s": s["redis_publish_s"], "pg_commits_s": s["pg_commits_s"], "payload_bytes_out_s": s.get("gw_bytes_out_s"),
        "wire_bytes_out_s": wire, "k6_cpu_pct": s["k6_cpu_pct"], "total_cores": s["total_cores"], "server_sync_p99": s["server_sync_p99_ms"], "loop_lag_p99": s["loop_lag_p99_ms"],
    })

def spread(xs):
    xs = [x for x in xs if x is not None]
    return None if not xs else {"median": round(st.median(xs), 2), "min": round(min(xs), 2), "max": round(max(xs), 2)}

out = {}
for v in ORDER:
    rs = runs.get(v)
    if not rs:
        continue
    out[v] = {"runs": [r["run"] for r in rs], "n": len(rs), "all_valid": all(r["valid"] for r in rs), "missing_total": sum(r["missing"] or 0 for r in rs),
              "load_start": spread([r["load_start"] for r in rs]), "invalid_notes": [r["notes"] for r in rs if r["notes"]]}
    for k in ["sync_p50", "sync_p95", "sync_p99", "ack_p50", "ack_p99", "ack_ratio", "gw_cpu_pct", "msgs_out_s", "msgs_in_s", "redis_publish_s", "pg_commits_s",
              "payload_bytes_out_s", "wire_bytes_out_s", "k6_cpu_pct", "total_cores", "server_sync_p99", "loop_lag_p99"]:
        out[v][k] = spread([r[k] for r in rs])
base = out.get("baseline")
for v, o in out.items():
    if v == "baseline" or not base:
        o["verdict"] = "baseline" if v == "baseline" else "no baseline"
        continue
    d = o["sync_p99"]["median"] - base["sync_p99"]["median"]
    o["delta_p99_ms"] = round(d, 2)
    o["delta_p99_pct"] = round(100 * d / base["sync_p99"]["median"], 1) if base["sync_p99"]["median"] else None
    o["separated"] = o["sync_p99"]["max"] < base["sync_p99"]["min"]
    reasons = []
    if d >= 0: reasons.append("median p99 not better")
    if o["ack_p99"]["median"] > 1.2 * base["ack_p99"]["median"]: reasons.append(f"ack p99 {o['ack_p99']['median']} vs {base['ack_p99']['median']} ms (> +20 %)")
    if o["ack_ratio"]["median"] < base["ack_ratio"]["median"] - 0.001: reasons.append("ack ratio regressed")
    if not o["all_valid"] or o["missing_total"]: reasons.append("invalid run or missing acknowledged items")
    # A combination is kept only if it also beats its better part (here o3) beyond the run-to-run spread.
    if v == "o1o3" and "o3" in out and not reasons:
        part = out["o3"]
        if not o["sync_p99"]["max"] < part["sync_p99"]["min"]:
            reasons.append(f"no gain over o3 beyond the spread (p99 {o['sync_p99']['median']} [{o['sync_p99']['min']}-{o['sync_p99']['max']}] vs {part['sync_p99']['median']} [{part['sync_p99']['min']}-{part['sync_p99']['max']}] ms; its runs also started at a lower host load)")
    o["verdict"] = "keep" if not reasons else "drop: " + "; ".join(reasons)
os.makedirs("results/opt", exist_ok=True)
json.dump({"load": "ladder A, 50 documents, 2 gateways at 0.4 vCPU, one 240 s step", "variants": out}, open("results/opt/summary.json", "w"), indent=1)

def cell(o, k, d=0):
    s = o.get(k)
    return "-" if not s else f"{s['median']:.{d}f} [{s['min']:.{d}f}-{s['max']:.{d}f}]"
lines = ["| variant | editors | sync p50 ms | sync p99 ms | ack p99 ms | gateway CPU % of quota | gateway msgs/s out | Redis publishes/s | payload MB/s out | wire MB/s out (HAProxy) | delta p99 vs baseline | verdict |", "|---|---|---|---|---|---|---|---|---|---|---|---|"]
mb = lambda o, k: "-" if not o.get(k) else f"{o[k]['median'] / 1e6:.2f}"
for v, o in out.items():
    dl = "-" if "delta_p99_ms" not in o else f"{o['delta_p99_ms']:+.1f} ms ({o['delta_p99_pct']:+.0f} %){'' if o['separated'] else ', inside spread'}"
    lines.append(f"| {v} | {runs[v][0]['editors']} | {cell(o, 'sync_p50', 1)} | {cell(o, 'sync_p99', 1)} | {cell(o, 'ack_p99', 1)} | {cell(o, 'gw_cpu_pct')} | {cell(o, 'msgs_out_s')} | {cell(o, 'redis_publish_s')} | {mb(o, 'payload_bytes_out_s')} | {mb(o, 'wire_bytes_out_s')} | {dl} | {o['verdict']} |")
lines.append("")
lines.append("Median [min-max] of " + ", ".join(f"{v}: {o['n']}" for v, o in out.items()) + " runs; host load average at run start (median): " + ", ".join(f"{v} {o['load_start']['median']}" for v, o in out.items()))
open("results/opt_summary.md", "w").write("\n".join(lines) + "\n")

fig, ax = plt.subplots(1, 2, figsize=(11, 4.2))
names = list(out)
for a, key, title in [(ax[0], "sync_p99", "sync latency p99 (end to end, ms)"), (ax[1], "ack_p99", "ack latency p99 (ms)")]:
    med = [out[v][key]["median"] for v in names]
    lo = [out[v][key]["median"] - out[v][key]["min"] for v in names]
    hi = [out[v][key]["max"] - out[v][key]["median"] for v in names]
    a.bar(names, med, yerr=[lo, hi], color=["#888" if v == "baseline" else "#1b9e77" if str(out[v]["verdict"]).startswith("keep") else "#d95f02" for v in names], capsize=4)
    a.set_title(title, fontsize=10); a.tick_params(axis="x", labelrotation=30)
fig.suptitle("optimizations at fixed load (2 gateways, ladder A, 400 editors); bars = median, whiskers = min-max of 3 runs; green = kept, orange = dropped", fontsize=9)
fig.tight_layout(); fig.savefig("results/opt_p99.png", dpi=130)
print(open("results/opt_summary.md").read())
