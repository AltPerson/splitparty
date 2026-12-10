"""Compare local Worker traces from both revisions, with and without proposed quota enforcement."""
import json
import sys
from collections import defaultdict
from pathlib import Path

folder = Path(sys.argv[1])
fixture_transport = {"counterInit", "counterRemove", "purge", "emptyPurge", "retainedCounterExpiry"}
independent_clock = {"postWriteSync", "wakeSync", "counterInit", "counterRemove", "editBudgetRefused"}


def totals(rows):
    result = {key: sum(row[key] for row in rows) for key in
              ("calls", "attempts", "covered", "reads", "writes", "bytes", "gzipBytes", "resultBytes", "elapsed")}
    result["http"] = len(rows)
    result["applicationHttp"] = sum(row["action"] not in fixture_transport for row in rows)
    for metric in ("reads", "writes", "changes"):
        result["identity_" + metric] = sum(row["authorization"][metric] for row in rows)
        result["renewal_" + metric] = sum(row["session"][metric] for row in rows)
    result["otherReads"] = result["reads"] - result["identity_reads"]
    result["otherWrites"] = result["writes"] - result["identity_writes"]
    return result


def matched_intents(sample):
    return [(r["phase"], r["action"], r["actor"], r["second"], r["status"])
            for r in sample["raw"] if r["action"] not in independent_clock]


output = {}
for cadence in ("burst", "paused", "split"):
    traces = {}
    for revision in ("baseline", "candidate"):
        for mode in ("off", "on"):
            label = revision + "-" + mode
            path = folder / (label + "-" + cadence + ".json")
            traces[label] = json.loads(path.read_text(encoding="utf-8-sig"))
            assert len(traces[label]) == 11, path
    output[cadence] = {}
    for i, ref in enumerate(traces["baseline-off"]):
        fixture = ref["config"]["name"]
        result = {}
        for label, series in traces.items():
            sample = series[i]
            assert ref["config"] == sample["config"] and ref["visits"] == sample["visits"], fixture
            assert matched_intents(sample) == matched_intents(ref), (label, cadence, fixture)
            groups = defaultdict(list)
            for row in sample["raw"]:
                groups["phase/" + row["phase"]].append(row)
                groups["action/" + row["action"]].append(row)
                if row["phase"] != "diagnostic":
                    groups["lifecycle"].append(row)
                    groups["actor/" + row["actor"]].append(row)
            result[label] = {name: totals(rows) for name, rows in groups.items()}
            sizes = {r["action"]: r["dbBytes"] for r in sample["raw"]
                     if r["action"] in ("beforeRoom", "afterRoom", "completedDeletionStatus")}
            result[label]["databaseBytes"] = sizes
        for revision in ("baseline", "candidate"):
            on, off = [result[revision + "-" + mode]["lifecycle"] for mode in ("on", "off")]
            result[revision + "-enforcement-delta"] = {key: on[key] - off[key] for key in on}
        output[cadence][fixture] = result
(folder / "summary.json").write_text(json.dumps(output, separators=(",", ":")), encoding="utf8")
