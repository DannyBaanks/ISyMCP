"""Score all synthetic attempts without retaining client identifiers or image payloads."""
import json
import math
import sys
from functools import lru_cache
from pathlib import Path

truth = {"visual": [[.20,.24],[.68,.76],[1.36,1.48]], "audio": [[.40,.80],[1.20,1.60]]}


def score(events, key):
    target = truth[key]
    tolerance = .04 if key == 'visual' else .02

    @lru_cache(None)
    def match(i, used):
        if i == len(events):
            return (0, 0)
        best = match(i+1, used)
        for j, label in enumerate(target):
            errors = [abs(a-b) for a,b in zip(events[i],label)]
            if not used & (1 << j) and max(errors) <= tolerance+1e-9:
                n, neg = match(i+1, used | (1 << j))
                best = max(best, (n+1, neg-sum(errors)))
        return best

    n, negative_error = match(0, 0)
    return dict(tp=n, fp=len(events)-n, fn=len(target)-n,
                precision=n/len(events) if events else None, recall=n/len(target),
                f1=2*n/(len(events)+len(target)),
                mae_ms=round(abs(negative_error)*500/n, 4) if n else None)


def valid(events):
    return isinstance(events,list) and len(events)<=100 and all(
        isinstance(e,list) and len(e)==2 and
        all(type(x) in (int,float) and math.isfinite(x) for x in e)
        and 0<=e[0]<=e[1]<=2 for e in events)


def diagnostic_pairs(obj, key):
    # Post-hoc diagnostic only. Never repair a timestamp or override strict validity.
    value=obj.get(key)
    if valid(value):
        return value
    if isinstance(value,dict):
        value=value.get('eventos',obj.get('eventos_'+key))
    if isinstance(value,list) and value and all(isinstance(x,dict) for x in value):
        value=[pair for item in value for pair in item.get('intervalos',[item.get('intervalo')])]
    return value if valid(value) else None


def read_attempt(folder):
    info=json.loads((folder/'timing.json').read_text())
    traces=[json.loads(l) for l in (folder/'events.jsonl').read_text().splitlines()]
    log=folder/'calls.jsonl'
    calls=[json.loads(l) for l in log.read_text().splitlines()] if log.exists() else []
    items=[t['item'] for t in traces if t['type']=='item.completed' and t['item']['type']=='mcp_tool_call']
    usage=next((t.get('usage') for t in traces if t['type']=='turn.completed'), None)
    answer=folder/'answer.txt'
    raw=answer.read_text() if answer.exists() else ''
    try:
        obj=json.loads(raw)
    except ValueError:
        obj={}
    if not isinstance(obj,dict):
        obj={}
    scores={k:score(obj[k],k) for k in truth if valid(obj.get(k))}
    ok=bool(calls and not info['exit'] and isinstance(obj.get('resumen'),str)
            and len(scores)==2 and len(items)<=8 and sum(c['size'] for c in calls)<=6*1024**2)
    diagnostic={k:score(pairs,k) for k in truth if (pairs:=diagnostic_pairs(obj,k)) is not None}
    return dict(**info,raw=raw,valid=ok,fields=scores,post_hoc=diagnostic,calls=calls,attempted_calls=len(items),
                failures=[i['tool'] for i in items if i['status']!='completed'],usage=usage,
                processing_ms=sum(c['ms'] for c in calls),reply_bytes=sum(c['size'] for c in calls),
                image_bytes=sum(sum(c['images']) for c in calls))


if __name__=='__main__':
    folder=Path(sys.argv[1])
    order=json.loads((folder/'order.json').read_text())
    results=[read_attempt(folder/str(i)) for i in range(len(order)) if (folder/str(i)/'timing.json').exists()]
    assert [r['arm'] for r in results]==order[:len(results)]
    assert len({c['sha256'] for r in results for c in r['calls']})<=1
    print(json.dumps(dict(truth=truth,planned=order,attempts=results),indent=2,ensure_ascii=False))
