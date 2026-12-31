## @file report.py
"""Portable, allowlisted output. No camera URLs, raw Docker logs or credentials."""

import csv
import io
import json
from pathlib import Path
import statistics
import zipfile


## @brief Aggregate the allowed performance counters for each phase.
def summary(data, monitor):
    stats = {}
    for phase in ("devices", "recording", "joint"):
        rows = [r for r in data["hub"] if r["phase"] == phase]
        if rows:
            stats[phase] = {
                key: round(statistics.mean(r[key] for r in rows), 3)
                for key in ("cpu", "ws", "mem", "rx", "tx")
            }
            stats[phase].update(
                peak_cpu=max(r["cpu"] for r in rows), peak_ws=max(r["ws"] for r in rows)
            )
    if monitor:
        frames = sum(r["frames"] for r in monitor)
        dropped = sum(r["dropped"] for r in monitor)
        dt = sum(r["dt"] for r in monitor)
        stats["browser"] = dict(
            cpu=round(statistics.mean(r["cpuPct"] for r in monitor), 3),
            rss=round(statistics.mean(r["rssMiB"] for r in monitor), 3),
            fps=round((frames - dropped) / dt / 9, 3) if dt else None,
            frames=frames,
            dropped=dropped,
            dropped_pct=round(100 * dropped / frames, 3) if frames else None,
        )
    full = [c for c in data["clips"] if c["full"]]
    clips = full or data["clips"]
    seconds = sum(c["duration"] for c in clips)
    if seconds:
        stats["archive"] = dict(
            complete=len(full),
            verified=len(data["clips"]),
            MB_s=round(
                sum(c["bytes"] for c in clips)
                / seconds
                * len({c["camera"] for c in clips})
                / 1000000,
                3,
            ),
        )
    return stats


## @brief Write the portable report without disclosing service addresses or credentials.
def export(data, output, monitor):
    mode = "quick" if data["meta"]["quick"] else "full"
    prefix = f"fcplcn-hub-{mode}-{data['meta']['utc']}"
    data["summary"] = summary(data, monitor)
    raw = json.dumps(data, ensure_ascii=False, allow_nan=False)
    archive = output / (prefix + ".zip")
    with zipfile.ZipFile(archive, "x", compression=zipfile.ZIP_DEFLATED) as z:
        z.writestr("results.json", raw)
        for key in ("hub", "browser", "status", "clips"):
            if not data[key]:
                continue
            text = io.StringIO(newline="")
            writer = csv.DictWriter(text, fieldnames=data[key][0])
            writer.writeheader()
            writer.writerows(data[key])
            z.writestr(key + ".csv", text.getvalue().encode("utf-8-sig"))
        page = Path(__file__).with_name("report.html").read_text(encoding="utf-8")
        page = page.replace("__RESULTS__", raw.replace("<", "\\u003c"))
        z.writestr("report.html", page)
        archive.with_suffix(".html").write_text(page, encoding="utf-8")
    return archive
