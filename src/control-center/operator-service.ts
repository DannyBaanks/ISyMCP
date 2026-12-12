import type { Database } from "bun:sqlite";
import { openBridgeMonitorStack } from "../remote-monitor";
import { getConsole } from "../console-registry";

export interface TaskCounts {
  queued: number; waitingForApproval: number; waitingForAgent: number; received: number;
  running: number; completed: number; failed: number; cancelled: number; unknown: number;
}
export function readTaskCounts(db: Database): TaskCounts {
  const counts: TaskCounts = { queued:0, waitingForApproval:0, waitingForAgent:0, received:0, running:0, completed:0, failed:0, cancelled:0, unknown:0 };
  const key: Record<string, keyof TaskCounts> = {QUEUED:'queued',AWAITING_APPROVAL:'waitingForApproval',READY:'waitingForAgent',CLAIMED:'received',RUNNING:'running',SUCCEEDED:'completed',FAILED:'failed',CANCELLED:'cancelled',UNKNOWN:'unknown'};
  for(const row of db.query('SELECT state, COUNT(*) AS count FROM tasks GROUP BY state').all() as Array<{state:string;count:number}>) counts[key[row.state] || 'unknown'] += row.count;
  return counts;
}

export async function submitOperatorTask(input: unknown): Promise<{status:number;data:Record<string,unknown>}> {
  const body = input && typeof input==='object' ? input as Record<string,unknown> : {};
  const description = typeof body.description==='string' ? body.description.trim() : '';
  const requestId = typeof body.request_id==='string' ? body.request_id : '';
  const consoleId = typeof body.console_id==='string' ? body.console_id : '';
  const allowed = ['status:read','tests:run','report:write'];
  const actions = Array.isArray(body.actions) ? [...new Set(body.actions)].sort() : ['status:read'];
  if(!description || description.length>500 || !/^[a-zA-Z0-9_-]{1,64}$/.test(requestId) || !/^con-[a-f0-9]{8}$/.test(consoleId) || !actions.length || actions.some(a=>typeof a!=='string'||!allowed.includes(a))) {
    return {status:400,data:{ok:false,error:'Escribe una tarea de hasta 500 caracteres, elige un destino y selecciona las acciones solicitadas.'}};
  }
  const taskId='task-ui-'+requestId, operationId='op-ui-'+requestId;
  const stack=openBridgeMonitorStack();
  let target: ReturnType<typeof getConsole>;
  let existing: ReturnType<typeof stack.monitor.inspectTask>;
  try {
    existing=stack.monitor.inspectTask(taskId);
    if(existing && (existing.description!==description || existing.conversation_ref!=='console:'+consoleId || JSON.stringify([...existing.requested_actions].sort())!==JSON.stringify(actions))) {
      return {status:409,data:{ok:false,error:'Esta solicitud ya se usó para una tarea diferente. Revisa Actividad antes de reenviar.'}};
    }
    target=getConsole(stack.db,consoleId);
    if(!existing && (!target || target.alive!==true)) return {status:409,data:{ok:false,error:'El destino ya no está disponible. Actualiza los destinos o abre una consola desde Agentes.'}};
  } finally { stack.db.close(); }
  let dispatched: any;
  if(!existing) {
    const { dispatchControlCenterAction } = await import('./service');
    dispatched=await dispatchControlCenterAction('monitor.submit',{
      task_id:taskId,operation_id:operationId,idempotency_key:'ui-'+requestId,
      description,console_id:consoleId,workspace_id:target!.workspace_id,
      kind:actions.includes('tests:run')?'review_and_test':'diagnostics',requested_actions:actions,
    });
  }
  const latest=openBridgeMonitorStack();
  try {
    const task=latest.monitor.inspectTask(taskId);
    if(!task) return {status:400,data:{ok:false,error:dispatched?.error || 'La tarea no se pudo guardar.'}};
    if(task.description!==description || task.conversation_ref!=='console:'+consoleId || JSON.stringify([...task.requested_actions].sort())!==JSON.stringify(actions)) return {status:409,data:{ok:false,error:'Esta solicitud ya se usó para una tarea diferente.'}};
    return {status:200,data:{ok:true,already_submitted:Boolean(existing || dispatched?.ok===false),task:{
      task_id:task.task_id,operation_id:task.operation_id,description:task.description,state:task.state,updated_at:task.updated_at,
      recipient:{console_id:consoleId,name:target?.title||target?.agent||consoleId,agent:target?.agent},
    },delivery:dispatched?.result?.delivery ?? null}};
  } finally { latest.db.close(); }
}
