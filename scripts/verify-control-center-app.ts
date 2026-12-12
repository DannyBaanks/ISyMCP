// Browser -> controlled MCP host adapter -> real native server and router.
// --isolated-journey uses an isolated database; it never sends work to a real agent.
import { chromium } from "playwright-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBridgeMonitorStack } from "../src/remote-monitor";
import { createConsole } from "../src/console-registry";
import { respondTask } from "../src/monitor/tasks";
mkdirSync('.test-tmp',{recursive:true});
const isolated=process.argv.includes('--isolated-journey');
const home=isolated?mkdtempSync(join(tmpdir(),'isymcp-journey-')):undefined;
const env={...process.env,...(home?{CODEX_WEB_HTTP_HOME:home,CODEX_WEB_HTTP_MONITOR_DB:join(home,'monitor.sqlite')}: {})} as Record<string,string>;
if(home){const {db}=openBridgeMonitorStack(env);const c=createConsole(db,{taskId:'fixture-console',operationId:'fixture-console-op',title:'Antigravity de prueba',cwd:home,workspaceId:'test',agent:'agy'},env);db.query('UPDATE console_sessions SET agent_pid = ? WHERE console_id = ?').run(process.pid,c.console_id);db.close();}
const client=new Client({name:'operator-experience-verifier',version:'1'});
await client.connect(new StdioClientTransport({command:process.execPath,args:['src/mcp/main.ts','--contract','native'],env,stderr:'ignore'}));
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',headless:true,args:['--no-sandbox']});
const summary: Record<string,unknown>={isolated};
const calls: any[]=[];
try{
 const page=await browser.newPage({viewport:{width:1440,height:1000}});const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
 await page.exposeFunction('mcpCall',async(params:any)=>{const r=await client.callTool(params,undefined,{timeout:120000});const d=r.structuredContent as any;calls.push({path:params.arguments?.path,method:params.arguments?.method,action:params.arguments?.body?.action||params.arguments?.body?.command,status:d?.status});return {...r,content:[...(r.content as any[]||[]),{type:'text',text:'Host context after the structured data.'}]};});
 const resource=await client.readResource({uri:'ui://isymcp/control-center'});const html=(resource.contents[0] as any).text;
 const outer=`<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;background:#0d0d0d}iframe{border:0;width:100%;height:100vh}</style></head><body><iframe></iframe><script>
 const frame=document.querySelector('iframe');window.addEventListener('message',async e=>{if(e.source!==frame.contentWindow||!e.data.id)return;const m=e.data;try{const result=m.method==='ui/initialize'?{protocolVersion:'2026-01-26',hostInfo:{name:'Verification adapter',version:'1'},hostCapabilities:{serverTools:{}},hostContext:{theme:'dark',styles:{variables:{'--font-sans':'system-ui,sans-serif','--color-background-primary':'#0d0d0d','--color-text-primary':'#ececec','--color-text-secondary':'#a3a3a3'}}}}:await window.mcpCall(m.params);e.source.postMessage({jsonrpc:'2.0',id:m.id,result},'*');}catch(error){e.source.postMessage({jsonrpc:'2.0',id:m.id,error:{code:-32603,message:error.message}},'*');}});frame.srcdoc=${JSON.stringify(html).replaceAll('</','<\\/')};</script></body></html>`;
 await page.route('https://isymcp-verification.test/',r=>r.fulfill({contentType:'text/html;charset=utf-8',body:outer}));await page.goto('https://isymcp-verification.test/');
 const app=page.frameLocator('iframe');await app.locator('#op-connection').filter({hasText:'Conexión activa'}).waitFor({timeout:20000});
 const frame=page.frames().find(f=>f.url()==='about:srcdoc')!;
 async function nav(target:string){const parent=['cc-github','cc-media','cc-comfy'].includes(target)?'cc-tools':['cc-cli-deck','cc-catalog','cc-fuzz'].includes(target)?'cc-advanced':target;await app.locator('.cc-sidebar button[data-view="'+parent+'"]').click();if(parent!==target)await app.locator('#'+parent+' button[onclick="ccNavToTab(\''+target+'\')"]').click();}
 async function jsonOutput(id:string,action?:string){await frame.waitForFunction(([id,action])=>{try{const d=JSON.parse(document.getElementById(id)?.textContent||'');return !action||d.action===action;}catch{return false;}},[id,action],{timeout:60000});return JSON.parse(await app.locator('#'+id).textContent()||'{}');}
 summary.home={connected:true,computerNamed:Boolean((await app.locator('#op-computer').innerText()).trim()),duplicateTopNavigation:await app.locator('.cc-subnav').isVisible()};
 if(summary.home&&await app.locator('.cc-subnav').isVisible())throw new Error('Duplicate navigation is visible');
 await nav('cc-monitor');await app.locator('#op-activity-time').filter({hasText:'consultados'}).waitFor();summary.activity={loaded:true};
 if(isolated){
  await app.locator('#op-task-composer>summary').click();await app.locator('#op-task-target option').filter({hasText:'Antigravity de prueba'}).waitFor({state:'attached'});
  await app.locator('#op-task-description').fill('Revisar el proyecto de prueba');await app.locator('#op-task-target').selectOption({label:'Antigravity de prueba · agy'});
  await app.getByRole('button',{name:'Enviar tarea',exact:true}).click();await app.locator('#op-task-result').filter({hasText:'Tarea guardada'}).waitFor();
  const row=app.locator('.op-task').filter({hasText:'Revisar el proyecto de prueba'});await row.locator('.op-task-state').filter({hasText:'Esperando recepción'}).waitFor();
  const taskId=await row.getAttribute('data-task');const {db}=openBridgeMonitorStack(env);db.query("UPDATE tasks SET state='RUNNING', updated_at=? WHERE task_id=?").run(Date.now(),taskId!);db.close();
  await app.getByRole('button',{name:'Actualizar actividad',exact:true}).click();await row.locator('.op-task-state').filter({hasText:'En curso'}).waitFor();
  const stack=openBridgeMonitorStack(env);respondTask(stack.db,taskId!,'Resultado de prueba guardado');stack.db.close();
  await app.getByRole('button',{name:'Actualizar actividad',exact:true}).click();await row.locator('.op-task-state').filter({hasText:'Con resultado'}).waitFor();if(await row.getAttribute('open')===null)await row.locator('summary').first().click();await row.getByText('Resultado de prueba guardado',{exact:true}).waitFor();
  summary.journey={submitted:true,recipientNamed:true,states:['Esperando recepción','En curso','Con resultado'],note:'The test updates stored state in an isolated database; no real agent was launched or messaged.'};
 }
 await nav('cc-tui');await app.locator('#op-agent-list').filter({hasNotText:'Consultando consolas'}).waitFor();summary.agents={loaded:true};
 await nav('cc-catalog');await app.locator('.cc-item-btn').first().waitFor();summary.catalogue={actions:await app.locator('.cc-item-btn').count()};
 await app.locator('.cc-item-btn').filter({hasText:/^protocol\.read/}).click();await app.locator('#cc-action-form button[type="submit"]').click();await jsonOutput('cc-action-output','protocol.read');summary.catalogueAction=true;
 await nav('cc-cli-deck');await app.getByRole('button',{name:/Versión Instalada/}).click();await app.locator('#cc-cli-status-badge').filter({hasText:'EXIT 0'}).waitFor();summary.cli={exitCode:0,outputBytes:(await app.locator('#cc-cli-console').innerText()).length};
 if(!isolated){
  await nav('cc-github');await app.locator('#op-github-status').filter({hasText:'GitHub conectado como'}).waitFor({timeout:60000});summary.github={connected:true};
  await nav('cc-media');await app.getByText('Herramientas multimedia avanzadas',{exact:true}).click();await app.getByRole('button',{name:'Listar Activos Locales',exact:true}).click();await jsonOutput('cc-media-output','media.list');summary.media={connected:true};
  await nav('cc-comfy');await app.getByRole('button',{name:'Estado del Servicio ComfyUI',exact:true}).click();const comfy=await jsonOutput('cc-comfy-output','comfyui.status');summary.comfyui={connected:true,available:comfy.result?.available};
 }
 if(isolated){
  await nav('cc-github');const details=app.locator('details').filter({has:app.getByText('Iniciar una automatización en GitHub',{exact:true})});await details.locator('summary').first().click();
  await app.locator('#op-gh-project').fill('example/project');await app.locator('#op-gh-workflow').fill('tests.yml');await app.locator('#op-gh-branch').fill('main');await app.locator('#op-gh-preview').filter({hasText:'tests.yml en example/project, rama main'}).waitFor();
  await app.getByRole('button',{name:'Solicitar inicio',exact:true}).click();await app.locator('#op-gh-confirmation').filter({hasText:'Falta la aprobación del operador'}).waitFor();summary.workflow={scopedPreview:true,operatorApprovalRequired:true,dispatchedToGitHub:false};
 }
 await nav('cc-dashboard');await app.getByRole('button',{name:'Revisar mi equipo',exact:true}).click();await app.locator('#op-diagnostic').filter({hasText:'comprobaciones correctas'}).waitFor({timeout:30000});summary.diagnostic={loaded:true};
 // Edge-case presentation only: an unsuccessful diagnostic is still a valid report.
 // This fixture is never described as an observation of the operator's machine.
 await frame.evaluate(()=>{const oldFetch=window.fetch; (window as any).__operatorFetch=oldFetch; (window as any).fetch=async(input:any,init:any)=>String(input).endsWith('/diagnostic')?new Response(JSON.stringify({ok:false,summary:{correct:2,warnings:1,failed:1},checks:[{label:'Comprobación de prueba',status:'fail',detail:'Caso de prueba de presentación'}]}),{status:200,headers:{'content-type':'application/json'}}):oldFetch(input,init);});
 await app.getByRole('button',{name:'Revisar mi equipo',exact:true}).click();await app.locator('#op-diagnostic').filter({hasText:'2 comprobaciones correctas · 1 avisos · 1 problemas'}).waitFor();
 summary.diagnosticFailurePresentation={fixture:true,rendered:true};
 await frame.evaluate(()=>{window.fetch=(window as any).__operatorFetch;});
 await app.getByRole('button',{name:'Revisar mi equipo',exact:true}).click();await app.locator('#op-diagnostic').filter({hasText:'comprobaciones correctas',hasNotText:'Caso de prueba de presentación'}).waitFor();

 await page.setViewportSize({width:390,height:844});const mobile=await app.locator('body').evaluate(e=>({width:e.scrollWidth,viewport:innerWidth}));if(mobile.width>mobile.viewport)throw new Error('Mobile overflow '+JSON.stringify(mobile));summary.mobile=mobile;
 if(errors.length)throw new Error(errors.join('\n'));summary.browserErrors=errors;summary.host='controlled browser host adapter; real native MCP and router';summary.calls=calls;
 await Bun.write('.test-tmp/'+(isolated?'operator-journey.json':'operator-live.json'),JSON.stringify(summary,null,2));console.log(JSON.stringify(summary,null,2));
} finally {await browser.close();await client.close();if(home)rmSync(home,{recursive:true,force:true});}
