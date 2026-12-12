"""Explicit opt-in synthetic pilot. Only the generated fixture is exposed over MCP."""
import argparse, json, os, pathlib, random, shutil, subprocess, tempfile, time
parser=argparse.ArgumentParser()
parser.add_argument('--run-luna-synthetic',action='store_true',required=True)
parser.add_argument('--structured',action='store_true',help='Follow-up only: constrain JSON and serialize tool calls')
args=parser.parse_args()
repo=pathlib.Path(__file__).resolve().parents[2]
base=repo/'.test-tmp'
base.mkdir(exist_ok=True)
dest=pathlib.Path(tempfile.mkdtemp(prefix='pilot-',dir=base))
print(dest,flush=True)
(dest/'mode.json').write_text(json.dumps({'structured':args.structured}))
prompt=(repo/'docs/video2/protocol.md').read_text().split('\n> ')[1].split('\n')[0]
prompt+=' Usa las herramientas MCP visual y audio para el clip. Si tienes inspect, verifica los cambios con imágenes. Máximo 8 llamadas. No uses otras herramientas ni fuentes.'
order=[arm for i in range(3) for arm in random.SystemRandom().sample('BC',2)]
(dest/'order.json').write_text(json.dumps(order))
for i,arm in enumerate(order):
    cwd=dest/str(i)
    cwd.mkdir()
    server_args=[str(repo/'scripts/video2/pilot-server.ts'),arm]
    if args.structured:
        server_args.append('--serialize')
    config='mcp_servers.observation={command='+json.dumps(shutil.which('bun'))+',args='+json.dumps(server_args)+',required=true}'
    cmd=['codex','exec','--ignore-user-config','--ephemeral','--skip-git-repo-check','--json','--color','never',
         '--sandbox','read-only','-c','approval_policy="never"','--disable','apps','--disable','plugins','--disable','shell_tool','--disable','multi_agent',
         '-c','project_doc_max_bytes=0','-c','model_reasoning_effort="medium"','-c','web_search="disabled"',
         '-c',config,'-m','gpt-6-luna','-o','answer.txt',prompt]
    if args.structured:
        cmd[-1:-1]=['--output-schema',str(repo/'docs/video2/answer.schema.json')]
    start=time.monotonic()
    env={k:os.environ[k] for k in ['HOME','PATH','LANG','USER'] if k in os.environ}
    with (cwd/'events.jsonl').open('xb') as out,(cwd/'stderr.log').open('xb') as err:
        try:
            code=subprocess.run(cmd,cwd=cwd,env=env,stdin=subprocess.DEVNULL,stdout=out,stderr=err,timeout=120).returncode
        except subprocess.TimeoutExpired:
            code=124
    info={'arm':arm,'exit':code,'wall_seconds':round(time.monotonic()-start,3)}
    (cwd/'timing.json').write_text(json.dumps(info))
    print(i,info,flush=True)
    if code or not (cwd/'calls.jsonl').exists():break
