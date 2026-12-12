import { afterAll, beforeAll, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBridgeMonitorStack } from "../src/remote-monitor";
import { insertTask } from "../src/monitor/tasks";
import { createConsole } from "../src/console-registry";
import { getControlCenterOverview, getControlCenterTasks } from "../src/control-center/service";
import { handleControlCenterApi } from "../src/control-center/router";
let home: string, consoleId: string;
const prior: Record<string, string | undefined> = {};
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "isymcp-operator-"));
  for (const [k,v] of Object.entries({CODEX_WEB_HTTP_HOME:home,CODEX_WEB_HTTP_MONITOR_DB:join(home,"monitor.sqlite")})) {
    prior[k]=process.env[k]; process.env[k]=v;
  }
  const {db}=openBridgeMonitorStack();
  const rec=createConsole(db,{taskId:'console-fixture',operationId:'console-op',title:'Antigravity de prueba',cwd:home,workspaceId:'test',agent:'agy'});
  consoleId=rec.console_id;
  db.query('UPDATE console_sessions SET agent_pid = ? WHERE console_id = ?').run(process.pid,consoleId);
  for(const state of ['QUEUED','READY','RUNNING','AWAITING_APPROVAL','SUCCEEDED','FAILED']) insertTask(db,{
    task_id:'count-'+state,operation_id:'op-'+state,idempotency_key:'key-'+state,goal_id:'test',conversation_ref:'console:'+consoleId,
    lease_id:'test',workspace_id:'test',kind:'diagnostics',description:'Tarea '+state,requested_actions:['status:read'],state,reason:'fixture',
  });
  db.close();
});
afterAll(()=>{for(const [k,v]of Object.entries(prior)){if(v===undefined)delete process.env[k];else process.env[k]=v;}rmSync(home,{recursive:true,force:true});});
async function submit(body: unknown){const url=new URL('http://127.0.0.1/api/control-center/tasks');return handleControlCenterApi(new Request(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}),url);}
it('separates queue, agent reception and running counts without counting completed tasks as pending',async()=>{
 const d=await getControlCenterOverview('59999');
 expect(d.computer?.name).toBeTruthy();
 expect(d.monitor.counts).toMatchObject({queued:1,waitingForAgent:1,running:1,waitingForApproval:1,completed:1,failed:1});
});
it('returns a task name, named recipient and stored update time',()=>{
 const t=getControlCenterTasks(20).find(t=>t.task_id==='count-READY')!;
 expect(t.recipient?.name).toBe('Antigravity de prueba');
 expect(t.recipient?.console_id).toBe(consoleId);
 expect(t.description).toBe('Tarea READY');expect(t.updated_at).toBeGreaterThan(0);
});
it('creates a targeted task with generated IDs and returns the same record on retry',async()=>{
 const body={request_id:'operator-request-1',description:'Revisar el proyecto de prueba',console_id:consoleId,actions:['status:read']};
 const first=await submit(body);expect(first.status).toBe(200);const a=await first.json() as any;
 expect(a.ok).toBe(true);expect(a.task.description).toBe(body.description);expect(a.task.state).toBe('READY');
 const second=await submit(body);const b=await second.json() as any;expect(b.task.task_id).toBe(a.task.task_id);expect(b.already_submitted).toBe(true);
 const conflict=await submit({...body,description:'Otra tarea'});expect(conflict.status).toBe(409);
});
it('rejects a missing or disconnected target before enqueuing',async()=>{
 expect((await submit({request_id:'bad-target',description:'No enviar',console_id:'con-deadbeef',actions:['status:read']})).status).toBe(409);
 expect(getControlCenterTasks(30).some(t=>t.description==='No enviar')).toBe(false);
});

it('keeps a reused request ID bound to its original task even for simultaneous submissions',async()=>{
 const base={request_id:'simultaneous-request',console_id:consoleId,actions:['status:read']};
 const results=await Promise.all([submit({...base,description:'Solicitud A'}),submit({...base,description:'Solicitud B'})]);
 expect(results.map(r=>r.status).sort()).toEqual([200,409]);
});
