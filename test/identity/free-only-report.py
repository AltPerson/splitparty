"""Reconcile a free-only lifecycle stage against its clean Git checkout and raw request rows."""
import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
from pathlib import Path
import subprocess
from zipfile import ZipFile

CASES = {"15": (15, "shared"), "30": (30, "shared"), "devices": (30, "devices"), "free": (28, "free")}
BASELINE = "44ee22921c78507cfdf99f1eb528b78c148b2ab5"
BASELINE_TREE = "274ba3fbed5250bdfee582b34c1d0acf97babad2"
BASELINE_ARCHIVE = "3e327b43313e6a51a9ad8459b86b11c878c2ff1697d861dfefd47c0af5d009aa"
COUNTER_FIELDS = ("reads", "writes", "sessionWrites", "attempts", "covered", "responseBytes", "sqlResultBytes", "calls")
PLANNING = {"workerInvocations": 70_000, "reads": 3_500_000, "writes": 70_000}
PROVIDER = {"workerInvocations": 100_000, "reads": 5_000_000, "writes": 100_000}


def digest(data):
    return sha256(data).hexdigest()


def sql_coverage(attempts, covered):
    assert 0 <= covered <= attempts
    return {"attempts": attempts, "covered": covered, "unknown": attempts-covered}


def period_cost(data, period):
    rows = [r for r in data["raw"] if r["period"] == period]
    totals = data["byPeriod"][period]
    worker = {k: sum(r[k] for r in rows) for k in COUNTER_FIELDS}
    assert all(count == totals[key] for key, count in worker.items())
    cron = sum(r["cron"] for r in rows)
    assert cron == totals["cron"] == (1 if period == "maintenance" else 288)
    assert len(rows)-cron == totals["http"]
    bodies = sum(r["responseBytes"] for r in rows if not r["cron"])
    assert bodies == totals["httpBodyBytes"]

    checkpoints = data["liveCheckpoints"]
    current = checkpoints.get(period, {})
    before = checkpoints["A"] if period == "B" else {}
    do = {k: current[k]-before.get(k, 0) for k in current if k != "storage"}
    assert min(do.values(), default=0) >= 0
    storage = {k: n-before.get("storage", {}).get(k, 0) for k, n in current.get("storage", {}).items()}
    assert min(storage.values(), default=0) >= 0
    costs = {
        "httpRequests": totals["http"], "upgrades": do.get("upgrades", 0), "cron": cron,
        "workerInvocations": len(rows)+do.get("upgrades", 0),
        "reads": worker["reads"]+do.get("reads", 0)+do.get("upgradeReads", 0),
        "writes": worker["writes"]+do.get("writes", 0)+do.get("upgradeWrites", 0),
        "sessionWrites": worker["sessionWrites"], "httpBodyBytes": bodies, "sqlResultBytesHttpCron": worker["sqlResultBytes"],
        "httpCron": worker, "do": do, "doStorageCalls": storage,
        "coverage": {
            "httpCron": sql_coverage(worker["attempts"], worker["covered"]),
            "upgrade": sql_coverage(do.get("upgradeAttempts", 0), do.get("upgradeCovered", 0)),
            "roomDO": sql_coverage(do.get("attempts", 0), do.get("covered", 0)),
        },
    }
    return costs


def summarize(data, case, stage):
    viewers, variant = CASES[case]
    assert (data["viewers"], data["variant"], data["stage"] if "stage" in data else "baseline") == (viewers, variant, stage)
    assert (data["mode"], data["groupSize"], data["people"], data["slots"], data["replacements"], data["edits"], data["migrations"]) == ("boundary", 5, 15, 50, 10, 100, 37)
    checks = {c["label"]: c["counts"] for c in data["checkpoints"]}
    assert checks["empty"]["rooms"] == 0 and checks["overlap"]["rooms"] == 10
    for key in ("rooms", "room_invitations", "participants", "expenses", "expense_participant_refs", "settlement_rounds", "settlement_audit", "calculation_versions", "room_lifecycle_audit", "room_cleanup"):
        assert checks["after purge"][key] == 0, key
    for key in ("room_creation_days", "room_creator_cooldowns", "foreign_room_holds"):
        assert checks["after counter retention"][key] == 0, key

    ops = defaultdict(Counter)
    signals = Counter()
    for row in data["raw"]:
        if row["period"] != "B":
            continue
        count = ops[row["action"]]
        count["count"] += 1
        for key in COUNTER_FIELDS:
            count[key] += row[key]
        if "snapshot" in row:
            signals[row["snapshot"]] += 1
    assert ops["finalize"]["count"] == 10 and ops["edit expense"]["count"] == 1000
    assert ops["add expense"]["count"]+ops["add with failed receipt read"]["count"] == 600
    assert ops["delete pending"]["count"] == 100
    snapshots = viewers*(10*(172 if variant=="free" else 171)+5)
    assert ops["subscriber snapshot"]["count"] == snapshots
    expected_calcs = snapshots if stage == "baseline" and variant != "shared" else 0
    assert ops.get("subscribed calculation", {}).get("count", 0) == expected_calcs
    navigations = ops.get("room navigation session", {}).get("count", 0)
    assert navigations == (1200+5+5*viewers if stage == "AB" else 0)
    if stage == "AB":
        assert all(r["sessionWrites"] == 0 for r in data["raw"] if r.get("activityIntent") == "passive")
    if variant != "shared":
        assert ops["former calculation"]["count"] == ops["return to prior room"]["count"] == 10
    if variant == "free":
        assert ops["issue before rotation"]["count"] == ops["late profile claim"]["count"] == 10

    live = data["liveTotals"]
    term = live["terminal"]
    assert term["hubs"] == 10 and term["sockets"] == term["alarms"] == term["checkpoints"] == 0
    assert term["callbacks"] == live["closes"] == live["upgrades"] == viewers*10+(0 if variant=="shared" else 10)
    alarms = live["alarmSamples"]
    assert all(min(r["reads"], r["writes"]) >= 0 and r["n"] > 0 for r in alarms)
    assert sum(r["n"] for r in alarms) == live["alarms"]
    for key, total in (("reads", "alarmReads"), ("writes", "alarmWrites")):
        assert sum(r["n"]*r[key] for r in alarms) == live[total]
    periods = {name: period_cost(data, name) for name in ("A", "B", "maintenance")}
    whole_keys = (*PLANNING, "sessionWrites", "httpBodyBytes")
    whole = {k: sum(p[k] for p in periods.values()) for k in whole_keys}
    for k, field in (("reads", "Reads"), ("writes", "Writes")):
        assert whole[k] == data["total"][k]+live["do"+field]+live["upgrade"+field]
    assert whole["workerInvocations"] == data["total"]["http"]+data["total"]["cron"]+live["upgrades"]

    b = periods["B"]
    sweep = periods["maintenance"]
    projected = {
        "reads": b["reads"]-b["do"]["alarmReads"]+14_400*max(r["reads"] for r in alarms)+sweep["reads"],
        "writes": b["writes"]-b["do"]["alarmWrites"]+14_400*max(r["writes"] for r in alarms)+sweep["writes"],
        "workerInvocations": b["workerInvocations"]+sweep["workerInvocations"],
        "alarmReadMax": max(r["reads"] for r in alarms), "alarmWriteMax": max(r["writes"] for r in alarms),
        "projectedDOFetchAndAlarmCalls": b["do"]["invocations"]-b["do"]["alarms"]+14_400,
    }
    reasons = {k: PLANNING[k]-max(b[k], projected[k]) for k in PLANNING}
    return {
        "periods": periods, "whole": whole, "continuousAlarmsAndDeferredSweep": projected, "planningMargin": reasons,
        "providerMargin": {k: v-max(b[k], projected[k]) for k,v in PROVIDER.items()},
        "knownCostGate": "PASS" if min(reasons.values())>=0 else "FAIL",
        "peakOperations": ops, "snapshotMix": signals, "terminal": term, "frames": live["frames"],
        "observedAlarmSamples": alarms, "doStorageCallsWhole": live["storageCalls"],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkout", type=Path)
    parser.add_argument("raw", type=Path, help="directory of <prefix>-{15,30,devices,free}.json")
    parser.add_argument("prefix")
    parser.add_argument("stage", choices=["baseline", "A", "AB"])
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    def git(*parts):
        return subprocess.check_output(["git", "-C", str(args.checkout), *parts], text=True).strip()
    git("diff", "--quiet", "HEAD")
    head = git("rev-parse", "HEAD")
    tree = git("rev-parse", "HEAD^{tree}")
    drivers = {p:digest((args.checkout/p).read_bytes()) for p in ("test/identity/beta-lifecycle.mjs", "test/identity/worker.ts", "test/realtime/lifecycle-worker.ts", "test/realtime/worker.ts")}
    if args.stage == "baseline":
        assert (head,tree) == (BASELINE,BASELINE_TREE)
        archive = args.raw/"capacity-verified-44ee229.zip"
        assert digest(archive.read_bytes()) == BASELINE_ARCHIVE
        with ZipFile(archive) as z:
            assert z.testzip() is None
            for case in CASES:
                name = f"{args.prefix}-{case}.json"
                assert digest(z.read(name)) == digest((args.raw/name).read_bytes())
    report = {"sourceCommit":head, "sourceTree":tree, "driversSha256":drivers, "stage":args.stage, "cases":{}}
    for case in CASES:
        name = f"{args.prefix}-{case}.json"
        raw = (args.raw/name).read_bytes()
        data = json.loads(raw)
        assert (data["head"],data["tree"],data["harnessSha256"]) == (head,tree,drivers["test/identity/beta-lifecycle.mjs"])
        result = summarize(data, case, args.stage)
        result.update(rawFile=name, rawBytes=len(raw), rawSha256=digest(raw))
        report["cases"][case] = result
        b = result["periods"]["B"]
        print(case, result["knownCostGate"], *(b[k] for k in (*PLANNING, "sessionWrites")), flush=True)
    args.output.write_text(json.dumps(report, indent=2)+"\n", encoding="utf-8")


if __name__ == "__main__":
    main()
