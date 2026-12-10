"""Aggregate matched local Worker/D1 traces. Supply the folder containing pass3-*.json."""
import json
import sys
from collections import defaultdict
from pathlib import Path

folder = Path(sys.argv[1])
def load(name):
    return json.loads((folder / ("pass3-" + name + ".json")).read_text(encoding="utf-8-sig"))

def total(rows):
    out = {key:sum(r[key] for r in rows) for key in ("attempts","calls","covered","reads","writes","bytes","elapsed")}
    out.update(events=len(rows), applicationHttp=sum(r["action"] not in ("purge","emptyPurge","retainedCounterExpiry",
                   "counterInit","counterRemove","oldSessionExtend","oldSessionNoop","newSessionExtend","newSessionNoop",
                   "freshness") for r in rows),
               missingMetadata=out["attempts"]-out["covered"])
    for key in ("reads","writes","changes"):
        out["identity_"+key]=sum(r["authorization"][key] for r in rows)
        out["renewal_"+key]=sum(r["session"][key] for r in rows)
    out.update(businessReads=out["reads"]-out["identity_reads"],businessWrites=out["writes"]-out["identity_writes"])
    return out

report={}
for cadence in ("burst","paused","split"):
    before, after = (load(v+"-"+cadence) for v in ("before","after"))
    assert len(before)==len(after)==11
    report[cadence]={}
    for old,new in zip(before, after):
        assert old["config"]==new["config"]
        shape=lambda r:(r["phase"],r["action"],r["actor"],r["second"],r["status"])
        assert list(map(shape,old["raw"]))==list(map(shape,new["raw"]))
        sides=[]
        for sample in (old,new):
            raw=sample["raw"]
            assert all(r["cadence"]==cadence for r in raw)
            groups=defaultdict(list)
            for r in raw:
                groups["phase/"+r["phase"]].append(r)
                groups["action/"+r["action"]].append(r)
                if r["phase"]!="diagnostic":
                    groups["lifecycle"].append(r)
                    groups["actor/"+r["actor"]].append(r)
            sides.append({name:total(group) for name,group in groups.items()})
        report[cadence][old["config"]["name"]]=dict(zip(("before","after"),sides))
(folder/"pass3-summary.json").write_text(json.dumps(report),encoding="utf8")
