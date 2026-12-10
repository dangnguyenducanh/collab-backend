"""Writes deploy/grafana/dashboards/collab.json (the one provisioned dashboard).
Run: PYTHONNOUSERSITE=1 ~/miniconda3/envs/swecy/bin/python scripts/gen-dashboard.py
A generator instead of hand-edited JSON: 14 panels differ only in query, unit and title.
"""
import json, pathlib

DS = {"type": "prometheus", "uid": "prom"}
panels = []
_id = [0]

def panel(title, exprs, unit="short", x=0, y=0, w=8, h=7, log=False, kind="timeseries", desc=""):
    _id[0] += 1
    targets = [{"datasource": DS, "expr": e, "legendFormat": l, "refId": chr(65 + i)} for i, (e, l) in enumerate(exprs)]
    custom = {"lineWidth": 1, "fillOpacity": 8, "showPoints": "never"}
    if log:
        custom["scaleDistribution"] = {"type": "log", "log": 10}
    panels.append({
        "id": _id[0], "type": kind, "title": title, "description": desc, "datasource": DS,
        "gridPos": {"x": x, "y": y, "w": w, "h": h}, "targets": targets,
        "fieldConfig": {"defaults": {"unit": unit, "custom": custom}, "overrides": []},
        "options": {"legend": {"displayMode": "list", "placement": "bottom"}, "tooltip": {"mode": "multi"}},
    })

R = "[10s]"
q = lambda p, metric, by="le, path": f"histogram_quantile({p}, sum by ({by}) (rate({metric}_bucket{R})))"

panel("Connections per gateway", [("sum by (instance) (collab_connections)", "{{instance}}")], x=0, y=0, desc="Open WebSockets (editors + viewers).")
panel("Open rooms per gateway", [("collab_rooms", "{{instance}}")], x=8, y=0)
panel("Messages per second", [
    ('sum(rate(collab_messages_total{dir="in"}' + R + '))', "in (all gateways)"),
    ('sum(rate(collab_messages_total{dir="out"}' + R + '))', "out (all gateways)")], unit="ops", x=16, y=0)
panel("Server sync latency (origin receive -> recipient socket)", [
    (q(0.5, "collab_sync_latency_seconds") , "p50 {{path}}"),
    (q(0.95, "collab_sync_latency_seconds"), "p95 {{path}}"),
    (q(0.99, "collab_sync_latency_seconds"), "p99 {{path}}")], unit="s", x=0, y=7, w=12,
    desc="Server-side only; the client-observed end-to-end latency comes from k6.")
panel("Ack latency p99 (EDIT received -> committed in Postgres)", [
    (q(0.99, "collab_ack_seconds", "le"), "p99 all gateways"),
    (q(0.5, "collab_ack_seconds", "le"), "p50 all gateways")], unit="s", x=12, y=7, w=12)
panel("Persist queue depth", [("collab_persist_queue_depth", "{{instance}}")], x=0, y=14)
panel("Group-commit batch size (mean)", [
    (f"sum by (instance) (rate(collab_persist_batch_size_sum{R})) / sum by (instance) (rate(collab_persist_batch_size_count{R}))", "{{instance}}")], x=8, y=14)
panel("Event-loop lag p99 (max per second)", [(q(0.99, "collab_event_loop_lag_seconds", "le, instance"), "{{instance}}")], unit="s", x=16, y=14)
panel("Gateway CPU (cores; quota 0.4)", [(f"rate(process_cpu_seconds_total{{job=\"gateway\"}}{R})", "{{instance}}")], unit="short", x=0, y=21,
      desc="Process CPU seconds per second. The container cap is 0.4 vCPU.")
panel("Gateway RSS", [("process_resident_memory_bytes{job=\"gateway\"}", "{{instance}}")], unit="bytes", x=8, y=21)
panel("Redis: publish errors and subscriber state", [
    ("sum(rate(collab_redis_publish_errors_total[30s]))", "publish errors/s"),
    ("min(collab_redis_state)", "subscriber up (min over gateways)")], x=16, y=21)
panel("WebSocket closes by code (per minute)", [("sum by (code) (increase(collab_ws_closes_total[1m]))", "{{code}}")], x=0, y=28)
panel("Compactions per minute", [("sum by (result) (increase(collab_compactions_total[1m]))", "{{result}}")], x=8, y=28)
panel("Updates committed per second", [(f"sum(rate(collab_updates_persisted_total{R}))", "all gateways"), (f"sum by (instance) (rate(collab_updates_persisted_total{R}))", "{{instance}}")], unit="ops", x=16, y=28)

dash = {
    "uid": "collab", "title": "collab-backend", "schemaVersion": 39, "version": 1, "editable": False,
    "time": {"from": "now-15m", "to": "now"}, "refresh": "5s", "timezone": "browser",
    "tags": ["collab"], "templating": {"list": []}, "annotations": {"list": []},
    "panels": panels,
}
out = pathlib.Path(__file__).resolve().parent.parent / "deploy/grafana/dashboards/collab.json"
out.write_text(json.dumps(dash, indent=1) + "\n")
print(f"wrote {out} ({len(panels)} panels)")
