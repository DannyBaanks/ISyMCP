"""Build a self-contained synthetic evidence viewer. No network or model calls."""
import base64
import hashlib
import json
import sys
from pathlib import Path

root=Path(__file__).resolve().parents[2]/'docs/video2'
demo=Path(sys.argv[1])
timeline=json.loads((demo/'timeline.json').read_text())
replica=json.loads((root/'evidence/replication.json').read_text())
assert timeline['sha256']==hashlib.sha256((demo/'sample.mkv').read_bytes()).hexdigest()
assert all(c['sha256']==timeline['sha256'] for a in replica['attempts'] for c in a['calls'])
assert len(replica['attempts'])==6 and all(a['valid'] for a in replica['attempts'])
def image(name,sha=None):
    b=(demo/name).read_bytes()
    if sha:
        assert hashlib.sha256(b).hexdigest()==sha
    return 'data:image/jpeg;base64,'+base64.b64encode(b).decode()
changes=[]
for event in timeline['items']:
    if event['kind']!='brief_change':
        continue
    metadata=json.loads((demo/f"inspect-{event['frame']}.json").read_text())
    assert metadata['sha256']==timeline['sha256']
    images=[dict(n=a['frame'],t=a['seconds'],src=image(f"frame-{a['frame']}.jpg",a['sha256'])) for a in metadata['artifacts']]
    changes.append(dict(start=event['seconds'],end=event['end_seconds'],images=images))
data=dict(changes=changes,sheet=image('baseline.jpg'),runs=replica['attempts'],truth=replica['truth'])
html=(Path(__file__).with_name('viewer.html')).read_text()
payload=json.dumps(data,ensure_ascii=False).replace('<','\\u003c')
with Path(sys.argv[2]).open('x') as out:
    out.write(html.replace('/*DATA*/null',payload))
