const button = (target: string, text: string) => `<button class="btn" onclick="ccNavToTab('${target}')">${text}</button>`;
function replaceSection(view: string, id: string, body: string): string {
  const re = new RegExp(`<section id="${id}" class="cc-view(?: active)?">[\\s\\S]*?<\\/section>`);
  return view.replace(re, `<section id="${id}" class="cc-view${id === 'cc-dashboard' ? ' active' : ''}">${body}</section>`);
}
export function enhanceOperatorView(view: string): string {
  view = view.replace(/<aside class="cc-sidebar"[\s\S]*?<\/aside>/, `<aside class="cc-sidebar" aria-label="Navegación de ISyMCP">
    <div class="cc-sidebar-title">ISyMCP</div>
    <button class="active" data-view="cc-dashboard" onclick="ccNavToTab('cc-dashboard')">Inicio</button>
    <button data-view="cc-monitor" onclick="ccNavToTab('cc-monitor')">Actividad</button>
    <button data-view="cc-tui" onclick="ccNavToTab('cc-tui')">Agentes</button>
    <button data-view="cc-tools" onclick="ccNavToTab('cc-tools')">Herramientas</button>
    <div class="cc-sidebar-footer"><button data-view="cc-advanced" onclick="ccNavToTab('cc-advanced')">Avanzado</button></div>
  </aside>`).replace('<h1>ISyMCP</h1><p>Herramientas y actividad de tu equipo.</p>', '<h1 id="op-page-title">Inicio</h1><p id="op-page-description">Tu equipo y lo que está pasando.</p><p id="op-machine-context" class="op-muted"></p>');
  view = view.replace('</nav>', '<button data-target="cc-tools">Herramientas</button><button data-target="cc-advanced">Avanzado</button></nav>');
  view = replaceSection(view,'cc-dashboard',`<div class="op-heading"><div><h2 id="op-computer">Conectando con tu equipo…</h2><p id="op-connection" role="status">Comprobando conexión</p><p id="op-checked" class="op-muted"></p></div><button class="btn" onclick="ccRefreshOverview()">Comprobar de nuevo</button></div>
    <div id="op-issues" aria-live="polite"></div>
    <div class="op-actions"><button class="btn" onclick="opCompose()">Enviar una tarea</button>${button('cc-monitor','Ver actividad')}<button class="btn" onclick="opDoctor()">Revisar mi equipo</button><button class="btn video-entry" id="video-entry" type="button">Analizar un video</button>${button('cc-github','GitHub')}</div>
    <div id="op-counts" class="op-counts"></div>
    <div id="op-diagnostic" aria-live="polite"></div>
    <details class="op-details"><summary>Ver detalles de la conexión</summary><pre id="op-health-details" class="cc-output">Esperando datos…</pre></details>`);
  view = replaceSection(view,'cc-monitor',`<div class="op-heading"><p id="op-activity-time" class="op-muted">Consultando tareas guardadas…</p><button class="btn" onclick="ccLoadTasks()">Actualizar actividad</button></div>
    <details id="op-task-composer" class="op-composer"><summary>Enviar una tarea</summary><form id="op-task-form" onsubmit="opSubmitTask(event)">
      <label class="op-field">¿Qué quieres que haga?<textarea id="op-task-description" class="cc-textarea" required maxlength="500" placeholder="Por ejemplo: revisa este proyecto y ejecuta sus pruebas"></textarea></label>
      <label class="op-field">¿A quién se la quieres enviar?<select id="op-task-target" class="cc-select" required><option value="">Cargando destinos…</option></select></label>
      <div class="op-inline"><button type="button" class="btn btn-sm" onclick="opLoadDestinations()">Actualizar destinos</button><button type="button" class="btn btn-sm" onclick="ccNavToTab('cc-tui')">Abrir un agente</button></div>
      <fieldset class="op-scopes"><legend>Acciones solicitadas</legend><label><input type="checkbox" name="op-scope" value="status:read" checked> Consultar estado</label><label><input type="checkbox" name="op-scope" value="tests:run"> Ejecutar pruebas</label><label><input type="checkbox" name="op-scope" value="report:write"> Guardar un informe</label></fieldset>
      <p class="op-muted">El agente conservará sus permisos actuales. Enviar una tarea no confirma que ya haya empezado.</p>
      <button class="btn" id="op-send-task" type="submit">Enviar tarea</button><p id="op-task-result" role="status"></p>
    </form></details><p id="op-activity-note" role="status" class="op-muted"></p><div id="op-task-list" aria-live="polite"></div>`);
  view = replaceSection(view,'cc-tui',`<div class="op-heading"><div><h2>Agentes en tu equipo</h2><p class="op-muted">Consolas registradas y su disponibilidad actual.</p></div><button class="btn" onclick="opLoadAgents()">Actualizar agentes</button></div><div id="op-agent-list"></div>
    <div class="op-section"><h2>Abrir Antigravity en tu computadora</h2><p>Escribe la instrucción que recibirá al abrirse.</p><form onsubmit="ccSpawnTui(event)">
      <label class="op-field">Instrucción<textarea id="cc-tui-prompt" class="cc-textarea" required placeholder="¿Qué quieres que haga Antigravity?"></textarea></label>
      <label class="op-field">Forma de trabajar<select id="cc-tui-mode" class="cc-select" onchange="ccCheckTuiDanger();opModeHelp()"><option value="plan">Planificar</option><option value="auto" selected>Trabajar con sus permisos actuales</option><option value="accept-edits">Aplicar ediciones automáticamente</option></select></label><p id="op-mode-help" class="op-muted">El agente ejecutará el trabajo con su política de permisos actual.</p>
      <div id="cc-tui-danger-box" class="cc-warn-box" style="display:none"><label><input type="checkbox" id="cc-tui-confirm"> Permitir que aplique ediciones automáticamente</label></div>
      <details class="op-details"><summary>Más opciones</summary><label class="op-field">Terminal<select id="cc-tui-terminal" class="cc-select"><option value="auto">Elegir automáticamente</option><option value="gui">Ventana de terminal</option><option value="tmux">Sesión en segundo plano</option></select></label><label class="op-field">Nombre de la consola<input id="cc-tui-title" class="cc-input" placeholder="Por ejemplo: Revisión del proyecto"></label></details>
      <button class="btn" type="submit">Abrir Antigravity</button><p id="op-launch-result" role="status"></p><details class="op-details"><summary>Ver respuesta técnica</summary><pre class="cc-output" id="cc-tui-output">Sin lanzamientos en esta vista.</pre></details></form></div>`);
  // La tarjeta de GitHub incluye secciones anidadas. Conserva su explorador completo.
  const github = '<section id="cc-github" class="cc-view">';
  view = view.replace(github, github + `<div class="op-heading"><div><h2 id="op-github-status">Comprobar tu conexión con GitHub</h2><p id="op-github-note" class="op-muted"></p></div><button class="btn" onclick="ccRunGithub('github.whoami')">Comprobar conexión</button></div>
    <div class="op-actions"><button class="btn" onclick="ccRunGithub('github.repos')">Ver proyectos</button><button class="btn" onclick="opGithubChanges()">Ver cambios propuestos</button></div><div id="op-github-results"></div>
    <details class="op-details"><summary>Iniciar una automatización en GitHub</summary><form onsubmit="opGithubWorkflow(event)"><label class="op-field">Proyecto<input class="cc-input" id="op-gh-project" required value="DannyBaanks/ISyMCP" placeholder="propietario/proyecto" oninput="opWorkflowPreview()"></label><label class="op-field">Automatización<input class="cc-input" id="op-gh-workflow" required placeholder="Por ejemplo: tests.yml" oninput="opWorkflowPreview()"></label><label class="op-field">Rama<input class="cc-input" id="op-gh-branch" required value="main" oninput="opWorkflowPreview()"></label><p id="op-gh-preview">Elige la automatización y revisa dónde se iniciará.</p><button class="btn" type="submit" id="op-gh-run">Solicitar inicio</button><p id="op-gh-confirmation" role="status"></p></form></details>
    <details class="op-details"><summary>Ver respuesta técnica</summary><pre id="cc-github-output" class="cc-output">Sin consultas en esta vista.</pre></details>`);
  view = view.replace('<section id="cc-media" class="cc-view">', '<section id="cc-media" class="cc-view"><p id="op-media-status" role="status"></p>').replace('<section id="cc-comfy" class="cc-view">','<section id="cc-comfy" class="cc-view"><p id="op-comfy-status" role="status"></p>');
  for(const id of ['cc-media-output','cc-comfy-output']) view=view.replace(new RegExp(`<pre class="cc-output" id="${id}">([\\s\\S]*?)<\\/pre>`),`<details class="op-details"><summary>Ver respuesta técnica</summary><pre class="cc-output" id="${id}">$1</pre></details>`);
  view=view.replace('Herramientas Multimedia Locales','Audio y video').replace('Análisis de video, espectrogramas de audio y hojas de contacto sin subir binarios a OpenAI.','Consulta los archivos que ya registraste en ISyMCP.').replace('Consultar URL de YouTube / Shorts:','Buscar un enlace en tus medios registrados:').replace('Supervisa el servicio ComfyUI en loopback y consulta los workflows registrados.','Comprueba si ComfyUI está disponible y consulta tus flujos de trabajo.').replace('ComfyUI — Generación Local de Imágenes','Imágenes en tu equipo');
  const extra=`<section id="cc-tools" class="cc-view"><div class="op-tool-list"><button onclick="ccNavToTab('cc-github')"><strong>GitHub</strong><span>Proyectos, cambios propuestos y automatizaciones</span></button><button onclick="ccNavToTab('cc-media')"><strong>Audio y video</strong><span>Archivos registrados y consultas de medios</span></button><button onclick="ccNavToTab('cc-comfy')"><strong>Imágenes</strong><span>Estado de ComfyUI y flujos de trabajo registrados</span></button></div></section>
  <section id="cc-advanced" class="cc-view"><p class="op-muted">Diagnóstico y herramientas técnicas de ISyMCP.</p><div class="op-tool-list"><button onclick="ccNavToTab('cc-cli-deck')"><strong>Comandos</strong><span>Ejecutar comandos y consultar su salida</span></button><button onclick="ccNavToTab('cc-catalog')"><strong>Catálogo técnico</strong><span>Contratos y parámetros de las acciones MCP</span></button><button onclick="ccNavToTab('cc-fuzz')"><strong>Pruebas del sistema</strong><span>Fuzzing y protocolo de coordinación</span></button></div></section>`;
  return view.replace('</main>',extra+'</main>');
}

export const OPERATOR_STYLE = `
.cc-subnav { display:none; }
.cc-sidebar { position:sticky; top:0; height:100vh; display:flex; flex-direction:column; }
.cc-sidebar-footer { margin-top:auto; }
.cc-page-title { margin-bottom:36px; }
.op-heading { display:flex; justify-content:space-between; gap:20px; align-items:flex-start; margin-bottom:24px; }
.op-heading h2,.op-section h2 { font:600 20px/1.4 var(--sans); margin:0 0 6px; letter-spacing:-.02em; }
.op-muted { color:var(--mute); font-size:13px; line-height:1.6; }
.op-heading p { margin:4px 0; }
.op-actions,.op-inline { display:flex; gap:10px; flex-wrap:wrap; margin:20px 0; }
.op-note { border-left:2px solid var(--line); padding:8px 16px; margin:12px 0; line-height:1.6; }
.op-counts { display:flex; gap:32px; flex-wrap:wrap; margin:32px 0; }
.op-counts strong { display:block; font:600 24px/1.4 var(--sans); font-variant-numeric:tabular-nums; }
.op-counts span { font-size:13px; color:var(--mute); }
.op-details { margin:20px 0; }
.op-details summary,.op-composer>summary { cursor:pointer; font-size:14px; padding:8px 0; }
.op-field { display:flex; flex-direction:column; gap:8px; margin:18px 0; font-size:14px; max-width:720px; }
.op-scopes { border:0; padding:0; margin:20px 0; display:flex; gap:16px; flex-wrap:wrap; font-size:14px; }
.op-scopes legend { margin-bottom:10px; color:var(--mute); font-size:13px; }
.cc-root input[type="checkbox"] { accent-color:var(--ink); }
.op-scopes label { display:flex; gap:7px; align-items:center; }
.op-composer { margin:16px 0 28px; border-block:1px solid var(--line); padding:8px 0; }
.op-task { border-top:1px solid var(--line); padding:4px 0; }
.op-task>summary { list-style:none; cursor:pointer; display:flex; align-items:center; justify-content:space-between; gap:20px; padding:16px 0; }
.op-task summary::-webkit-details-marker { display:none; }
.op-task strong { display:block; font:500 14px/1.6 var(--sans); overflow-wrap:anywhere; }
.op-task small { display:block; color:var(--mute); font-size:12px; margin-top:4px; }
.op-task-state { color:var(--mute); font-size:13px; white-space:nowrap; }
.op-task-body { padding:0 0 20px; font-size:14px; line-height:1.6; }
.op-section { border-top:1px solid var(--line); margin-top:36px; padding-top:28px; }
.op-tool-list { display:grid; gap:0; }
.op-tool-list button,.op-tool-list a { display:flex; flex-direction:column; gap:5px; padding:20px 4px; text-align:left; background:transparent; color:var(--ink); border:0; border-bottom:1px solid var(--line); text-decoration:none; cursor:pointer; font:14px var(--sans); }
.op-tool-list button:hover,.op-tool-list a:hover { background:var(--panel); }
.op-tool-list strong { font-weight:500; }
.op-tool-list span { color:var(--mute); font-size:13px; line-height:1.5; }
@media(max-width:800px){ .cc-sidebar{position:static;height:auto;display:flex;flex-direction:row;overflow-x:auto;border-right:0;border-bottom:1px solid var(--line);padding:10px;gap:4px}.cc-sidebar-title{display:none}.cc-sidebar button{white-space:nowrap;width:auto;margin:0;padding:10px}.cc-sidebar-footer{margin:0}.op-heading{flex-wrap:wrap}.op-task>summary{align-items:flex-start;gap:12px}.op-task-state{white-space:normal;max-width:110px;flex-shrink:0}.op-counts{gap:20px}}
`;
