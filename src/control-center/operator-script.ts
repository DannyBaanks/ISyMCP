export const OPERATOR_SCRIPT = String.raw`
let opLastOverview = null;
let opLastTasksAt = null;
let opTaskSignature = '';
let opSubmission = null;
let opWorkflow = null;
const opPage = {
 'cc-dashboard':['Inicio','Tu equipo y lo que está pasando.'],
 'cc-monitor':['Actividad','Envía tareas y consulta su último estado guardado.'],
 'cc-tui':['Agentes','Abre un agente o consulta las consolas de tu equipo.'],
 'cc-tools':['Herramientas','Conecta tu trabajo con los servicios de tu equipo.'],
 'cc-github':['GitHub','Proyectos, cambios propuestos y automatizaciones.'],
 'cc-media':['Audio y video','Consulta tus medios registrados.'],
 'cc-comfy':['Imágenes','Herramientas locales de imagen.'],
 'cc-advanced':['Avanzado','Diagnóstico y herramientas técnicas.'],
 'cc-cli-deck':['Comandos','Ejecuta comandos y consulta su salida.'],
 'cc-catalog':['Catálogo técnico','Contratos y parámetros de las acciones MCP.'],
 'cc-fuzz':['Pruebas del sistema','Fuzzing y protocolo de coordinación.']
};
const opStateNames = {QUEUED:'En cola',AWAITING_APPROVAL:'Esperando aprobación',READY:'Esperando recepción',CLAIMED:'Recibida',RUNNING:'En curso',SUCCEEDED:'Con resultado',FAILED:'Falló',CANCELLED:'Cancelada',UNKNOWN:'Estado por comprobar'};
function opEl(tag,text,className) { const el=document.createElement(tag); if(text!==undefined)el.textContent=text; if(className)el.className=className; return el; }
function opText(id,text) { const el=document.getElementById(id); if(el)el.textContent=text; }
function opTime(value) { const date=new Date(value); return Number.isFinite(date.getTime())?date.toLocaleString('es',{dateStyle:'short',timeStyle:'medium'}):'Fecha no disponible'; }
function opRaw(id,data) { opText(id,JSON.stringify(data,null,2)); }
function opDetails(parent,title,data) { const d=opEl('details',undefined,'op-details');d.append(opEl('summary',title),opEl('pre',typeof data==='string'?data:JSON.stringify(data,null,2),'cc-output'));parent.appendChild(d);return d; }
async function opApi(path,options={}) { const response=await fetch(path,options);const data=await response.json();if(!response.ok||data.ok===false)throw new Error(data.error||'No se pudo completar la consulta.');return data; }
async function opDispatch(action,args={}) { return opApi('/api/control-center/dispatch',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action,arguments:args})}); }

async function ccRefreshOverview() {
 try {
  const data=await opApi('/api/control-center/overview');opLastOverview=data;
  opText('op-computer',data.computer?.name||'Este equipo');
  opText('op-machine-context','Equipo: '+(data.computer?.name||'Este equipo'));
  opText('op-connection','Conexión activa · esta consulta llegó a tu computadora');
  opText('op-checked','Comprobado: '+opTime(data.ts));
  opRaw('op-health-details',data);
  const issues=document.getElementById('op-issues');issues.replaceChildren();
  if(data.monitor.status!=='up')issues.appendChild(opEl('p','El servicio de seguimiento no responde. Puedes consultar el último estado guardado de las tareas; comprueba su progreso antes de reenviarlas.','op-note'));
  const offline=data.services.filter(s=>['bridge','mcp-broker'].includes(s.id)&&s.status==='down');
  if(offline.length)issues.appendChild(opEl('p','Algunos servicios locales no responden. Usa «Revisar mi equipo» para identificar qué necesita atención.','op-note'));
  const container=document.getElementById('op-counts');container.replaceChildren();
  if(data.monitor.counts) {
   const c=data.monitor.counts;
   for(const [label,count]of [['En cola',c.queued],['Esperando recepción',c.waitingForAgent],['Recibidas',c.received],['En curso',c.running],['Esperando aprobación',c.waitingForApproval]]) {
    const item=opEl('div');item.append(opEl('strong',String(count)),opEl('span',label));container.appendChild(item);
   }
  } else container.appendChild(opEl('p','No se pudieron consultar los contadores de tareas.','op-muted'));
 } catch(error) {
  opText('op-connection','No se pudo comprobar la conexión: '+error.message);
  if(opLastOverview)opText('op-checked','Última comprobación correcta: '+opTime(opLastOverview.ts));
 }
}
async function opDoctor() {
 const box=document.getElementById('op-diagnostic');box.replaceChildren(opEl('p','Revisando tu equipo…'));
 try {
  const response=await fetch('/api/control-center/diagnostic');
  if(!response.ok)throw new Error('El diagnóstico no pudo responder.');
  const d=await response.json();
  box.replaceChildren(opEl('h3','Revisión de tu equipo'),opEl('p',d.summary.correct+' comprobaciones correctas · '+d.summary.warnings+' avisos · '+d.summary.failed+' problemas'));
  const details=opEl('details',undefined,'op-details');details.appendChild(opEl('summary','Ver diagnóstico'));
  for(const check of d.checks)details.appendChild(opEl('p',check.label+': '+({ok:'Correcto',warn:'Aviso',fail:'Requiere atención'}[check.status]||check.status)+' — '+check.detail));
  box.appendChild(details);
 }catch(e){box.replaceChildren(opEl('p','No se pudo completar la revisión: '+e.message));}
}
async function opCompose() {
 ccNavToTab('cc-monitor');document.getElementById('op-task-composer').open=true;
 await opLoadDestinations();document.getElementById('op-task-description').focus();
}
async function opLoadDestinations() {
 const select=document.getElementById('op-task-target');const selected=select.value;
 try {
  const data=await opApi('/api/control-center/agents');
  select.replaceChildren(new Option('Elige una consola', ''));
  const live=data.consoles.filter(c=>c.alive===true);
  for(const c of live)select.add(new Option((c.name||c.agent)+' · '+c.agent,c.console_id));
  if(live.some(c=>c.console_id===selected))select.value=selected;
  document.getElementById('op-send-task').disabled=!live.length;
  if(!live.length)opText('op-task-result','No hay consolas activas registradas. Abre un agente y actualiza los destinos.');
 }catch(e){select.replaceChildren(new Option('No se pudieron cargar los destinos',''));document.getElementById('op-send-task').disabled=true;opText('op-task-result',e.message);}
}
async function opSubmitTask(event) {
 event.preventDefault();const button=document.getElementById('op-send-task');button.disabled=true;
 const description=document.getElementById('op-task-description').value.trim();
 const console_id=document.getElementById('op-task-target').value;
 const actions=Array.from(document.querySelectorAll('input[name="op-scope"]:checked')).map(e=>e.value);
 const signature=JSON.stringify({description,console_id,actions});
 if(opSubmission?.signature!==signature)opSubmission={signature,id:globalThis.crypto?.randomUUID?.()||Date.now().toString(36)+'-'+Math.random().toString(36).slice(2)};
 opText('op-task-result','Guardando y enviando la tarea…');
 try {
  const data=await opApi('/api/control-center/tasks',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({description,console_id,actions,request_id:opSubmission.id})});
  let text=(data.already_submitted?'Esta tarea ya estaba guardada':'Tarea guardada')+' para '+data.task.recipient.name+'. Consulta su estado en la lista de Actividad.';
  if(data.delivery?.delivered)text+=' Entregada a la consola; falta confirmar que el agente haya empezado.';
  if(data.delivery?.reason==='agent_spawn_disabled')text+=' La entrega automática está bloqueada por los permisos actuales.';
  opText('op-task-result',text);await ccLoadTasks();
  const row=document.getElementById('op-task-'+data.task.task_id);if(row){row.open=true;row.scrollIntoView({block:'nearest'});}
 } catch(e){opText('op-task-result','No se pudo completar el envío: '+e.message);}
 finally{button.disabled=false;}
}
async function ccLoadTasks() {
 try {
  const data=await opApi('/api/control-center/tasks?limit=50');opLastTasksAt=new Date().toISOString();
  const prefix=opLastOverview?.monitor.status==='down'?'Último estado guardado':'Estados guardados';
  opText('op-activity-time',prefix+' · consultados '+opTime(opLastTasksAt));opText('op-activity-note','');
  const signature=JSON.stringify(data.tasks);if(signature===opTaskSignature)return;opTaskSignature=signature;
  const list=document.getElementById('op-task-list');const opened=new Set(Array.from(list.querySelectorAll('details.op-task[open]')).map(e=>e.dataset.task));list.replaceChildren();
  if(!data.tasks.length){list.appendChild(opEl('p','Todavía no hay tareas. Puedes enviar una a una consola activa.','op-muted'));return;}
  for(const task of data.tasks) {
   const row=opEl('details',undefined,'op-task');row.id='op-task-'+task.task_id;row.dataset.task=task.task_id;row.open=opened.has(task.task_id);
   const summary=opEl('summary'),title=opEl('span');title.append(opEl('strong',task.description||'Tarea sin descripción'),opEl('small',(task.recipient?.name||'Destino no identificado')+' · '+opTime(task.updated_at)));
   summary.append(title,opEl('span',opStateNames[task.state]||task.state,'op-task-state'));row.appendChild(summary);
   const body=opEl('div',undefined,'op-task-body');
   body.appendChild(opEl('p',task.result_summary?task.result_summary.replace(/^\[ARGON-ACK\]\s*/,''):'Todavía no hay un resultado registrado.'));
   if(task.state==='READY')body.appendChild(opEl('p','La tarea está guardada para su destino. Aún no hay confirmación de recepción.','op-muted'));
   if(task.state==='AWAITING_APPROVAL'){const approve=opEl('button','Solicitar aprobación','btn');approve.onclick=()=>ccApproveTask(task.task_id);body.appendChild(approve);}
   opDetails(body,'Ver detalles',task);row.appendChild(body);list.appendChild(row);
  }
 }catch(e){opText('op-activity-note','No se pudo actualizar la actividad: '+e.message+(opLastTasksAt?' · Última consulta: '+opTime(opLastTasksAt):''));}
}
async function opLoadAgents() {
 const box=document.getElementById('op-agent-list');box.replaceChildren(opEl('p','Consultando consolas…','op-muted'));
 try {
  const data=await opApi('/api/control-center/agents');box.replaceChildren();
  if(!data.consoles.length)box.appendChild(opEl('p','No hay consolas registradas. Puedes abrir Antigravity abajo.','op-muted'));
  for(const agent of data.consoles){const item=opEl('div',undefined,'op-note');item.append(opEl('strong',agent.name),opEl('p',agent.agent+' · '+(agent.alive===true?'Proceso activo':agent.alive===false?'Proceso no disponible':'Disponibilidad por comprobar'),'op-muted'));box.appendChild(item);}
 }catch(e){box.replaceChildren(opEl('p','No se pudieron consultar los agentes: '+e.message));}
}
function opModeHelp() {
 opText('op-mode-help', {plan:'Planifica y consulta con el modo de planificación del agente.',auto:'El agente ejecutará el trabajo con su política de permisos actual.','accept-edits':'El agente podrá aplicar ediciones automáticamente. El lanzamiento puede requerir aprobación del operador.'}[document.getElementById('cc-tui-mode').value]);
}
function opSafeLink(url,text) { const a=opEl('a',text);try{const u=new URL(url);if(u.protocol==='https:'){a.href=u.href;a.target='_blank';a.rel='noopener noreferrer';}}catch{}return a; }
async function ccRunGithub(action,args={}) {
 opText('op-github-note','Consultando GitHub…');
 try {
  const data=await opDispatch(action,args);opRaw('cc-github-output',data);const value=data.result;
  const box=document.getElementById('op-github-results');box.replaceChildren();
  if(action==='github.whoami'&&value?.login){opText('op-github-status','GitHub conectado como '+value.login);opText('op-github-note','Conexión comprobada: '+opTime(Date.now()));}
  else if(Array.isArray(value)) {
   opText('op-github-note',value.length?value.length+' resultados recibidos.':'No hay resultados para esta consulta.');box.className='op-tool-list';
   for(const item of value){const link=opSafeLink(item.html_url,item.full_name||item.title||item.name||'Abrir en GitHub');box.appendChild(link);}
  }else opText('op-github-note','Consulta completada. Puedes abrir la respuesta técnica para ver el detalle.');
 }catch(e){opText('op-github-note','No se pudo completar la consulta: '+e.message);opRaw('cc-github-output',{ok:false,error:e.message});}
}
function opGithubChanges() { const project=document.getElementById('op-gh-project').value.trim().split('/');if(project.length!==2||!project.every(Boolean)){opText('op-github-note','Escribe el proyecto como propietario/proyecto en Más opciones de automatización.');return;}ccRunGithub('github.prs',{owner:project[0],repo:project[1]}); }
function opWorkflowPreview() { const project=document.getElementById('op-gh-project').value.trim(),workflow=document.getElementById('op-gh-workflow').value.trim(),branch=document.getElementById('op-gh-branch').value.trim();opText('op-gh-preview',workflow&&project&&branch?'Se iniciará '+workflow+' en '+project+', rama '+branch+'.':'Elige la automatización y revisa dónde se iniciará.'); }
async function opGithubWorkflow(event) {
 event.preventDefault();opWorkflowPreview();
 const projectParts=document.getElementById('op-gh-project').value.trim().split('/');const [owner,repo]=projectParts;const args={owner,repo,workflow_id:document.getElementById('op-gh-workflow').value.trim(),ref:document.getElementById('op-gh-branch').value.trim()};
 if(projectParts.length!==2||!owner||!repo||!args.workflow_id||!args.ref){opText('op-gh-confirmation','Completa proyecto, automatización y rama.');return;}
 const signature=JSON.stringify(args);if(opWorkflow?.signature!==signature)opWorkflow={signature,id:undefined};
 const button=document.getElementById('op-gh-run');button.disabled=true;
 try {
  const response=await fetch('/api/control-center/dispatch',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'github.dispatch',arguments:args,confirmation_id:opWorkflow.id})});const data=await response.json();opRaw('cc-github-output',data);
  if(data.requires_confirmation){if(data.confirmation)opWorkflow.id=data.confirmation.confirmation_id;opText('op-gh-confirmation','Falta la aprobación del operador. '+(data.warning||''));button.textContent='Comprobar aprobación e iniciar';}
  else if(data.ok&&data.result?.ok!==false){opText('op-gh-confirmation','GitHub aceptó el inicio de '+args.workflow_id+' en '+owner+'/'+repo+', rama '+args.ref+'.');opWorkflow=null;button.textContent='Solicitar inicio';}
  else opText('op-gh-confirmation',data.error||data.result?.error||'GitHub no confirmó el inicio.');
 }catch(e){opText('op-gh-confirmation',e.message);}finally{button.disabled=false;}
}
async function ccRunMedia(action,args={}) {
 opText('op-media-status','Consultando tus medios…');
 try{const data=await opDispatch(action,args);opRaw('cc-media-output',data);const result=data.result;const list=Array.isArray(result)?result:result?.assets||result?.media||result?.items;
 opText('op-media-status',action==='media.lookup'&&result?.found===false?'El medio no está registrado en tu biblioteca.':Array.isArray(list)?list.length+' medios registrados.':'Consulta completada. Abre la respuesta técnica para ver el resultado.');}
 catch(e){opText('op-media-status',e.message);opRaw('cc-media-output',{ok:false,error:e.message});}
}
async function ccRunComfy(action,args={}) {
 opText('op-comfy-status','Consultando las herramientas de imagen…');
 try{const data=await opDispatch(action,args);opRaw('cc-comfy-output',data);const result=data.result;const workflows=Array.isArray(result)?result:result?.workflows;
 opText('op-comfy-status',result?.available===false?'ComfyUI no está disponible en tu equipo. Abre el servicio y comprueba de nuevo.':result?.available===true?'ComfyUI está disponible en tu equipo.':Array.isArray(workflows)?workflows.length+' flujos de trabajo registrados.':'Consulta completada. Abre la respuesta técnica para ver el resultado.');}
 catch(e){opText('op-comfy-status',e.message);opRaw('cc-comfy-output',{ok:false,error:e.message});}
}
function opRoute(target) {
 const page=opPage[target];if(page){opText('op-page-title',page[0]);opText('op-page-description',page[1]);}
 const primary=['cc-github','cc-media','cc-comfy'].includes(target)?'cc-tools':['cc-cli-deck','cc-catalog','cc-fuzz'].includes(target)?'cc-advanced':target;
 document.querySelectorAll('.cc-sidebar button').forEach(button=>button.classList.toggle('active',button.dataset.view===primary));
 if(target==='cc-tui')opLoadAgents();
 if(target==='cc-github')ccRunGithub('github.whoami');
 if(target==='cc-monitor'&&document.getElementById('op-task-composer').open)opLoadDestinations();
}
if(document.querySelector) {
 document.querySelectorAll('.cc-subnav button').forEach(button=>button.addEventListener('click',()=>opRoute(button.dataset.target)));
 const composer=document.getElementById('op-task-composer');composer?.addEventListener('toggle',()=>{if(composer.open)opLoadDestinations();});
 const output=document.getElementById('cc-tui-output');
 if(output&&typeof MutationObserver==='function')new MutationObserver(()=>{try{const data=JSON.parse(output.textContent);opText('op-launch-result',data.requires_confirmation?'Falta la aprobación del operador. Abre la respuesta técnica para ver cómo aprobar.':data.ok?'La solicitud de apertura fue aceptada. Consulta los agentes para comprobar su estado.':data.error||'El agente no confirmó la apertura.');}catch{opText('op-launch-result',output.textContent);}}).observe(output,{childList:true,characterData:true,subtree:true});
 if(typeof setInterval==='function')setInterval(()=>{if(document.visibilityState!=='hidden'){if(document.getElementById('cc-monitor')?.classList.contains('active'))ccLoadTasks();else if(document.getElementById('cc-dashboard')?.classList.contains('active'))ccRefreshOverview();}},15000);
}
`;
