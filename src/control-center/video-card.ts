export const VIDEO_CARD_HTML = `
<div class="cc-card video-card" id="cc-video-card">
  <h3 id="video-card-heading" tabindex="-1">Analizar un video</h3>
  <form class="video-form" id="video-library-form">
    <label for="video-library">Video guardado</label>
    <div class="video-controls">
      <select id="video-library" disabled><option>Cargando biblioteca…</option></select>
      <button class="btn btn-go" type="submit" id="video-open" disabled>Ver capturas</button>
      <button class="btn" type="button" id="video-more" hidden>Cargar más</button>
      <button class="btn" type="button" id="video-retry" hidden>Volver a cargar</button>
    </div>
  </form>
  <details class="video-link">
    <summary>Buscar por enlace guardado</summary>
    <form class="video-form" id="video-link-form">
      <label for="video-url">Enlace del video</label>
      <div class="video-controls">
        <input id="video-url" type="url" placeholder="https://…" required maxlength="2048">
        <button class="btn" type="submit">Buscar video</button>
      </div>
    </form>
  </details>
  <p id="video-status" class="video-status" role="status"></p>
  <section id="video-result" aria-label="Capturas del video" hidden>
    <h4 id="video-title"></h4>
    <p id="video-range"></p>
    <div class="video-grid" id="video-grid"></div>
    <div class="video-controls video-pages">
      <button class="btn" type="button" id="video-previous">Tramo anterior</button>
      <button class="btn" type="button" id="video-next">Siguiente tramo</button>
    </div>
  </section>
  <dialog class="video-dialog" id="video-detail" aria-labelledby="video-detail-title">
    <div class="video-detail-header">
      <h4 id="video-detail-title"></h4>
      <form method="dialog"><button type="submit" class="btn">Cerrar</button></form>
    </div>
    <img id="video-detail-image" alt="">
    <form class="video-form" id="video-question-form" hidden>
      <label for="video-question">¿Qué quieres saber de esta imagen?</label>
      <input type="text" id="video-question" maxlength="500" placeholder="¿Qué dice el cartel?" required>
      <button class="btn btn-go" type="submit">Preguntar a ChatGPT</button>
    </form>
    <p class="video-status" id="video-question-status" role="status"></p>
    <a class="video-download" id="video-download" download="captura-isymcp.jpg">Descargar captura</a>
  </dialog>
</div>`;

export const VIDEO_CARD_STYLE = `
.video-card { max-width: 900px; }
.video-card [hidden] { display: none !important; }
.video-card h3 { font: 650 19px/1.25 var(--sans); }
.video-card h4 { color: var(--ink); margin: 0; font: 650 16px/1.35 var(--sans); overflow-wrap: anywhere; }
.video-card .btn, .video-entry { font-family: var(--sans); }
.video-form { display: grid; gap: 8px; }
.video-form label, .video-link summary { color: var(--ink); font-weight: 600; }
.video-form input, .video-form select {
  min-width: 0; width: 100%; padding: 9px 12px; border: 1px solid var(--line);
  border-radius: 8px; background: var(--bg); color: var(--ink); font: inherit;
}
.video-form .btn { justify-self: start; }
.video-controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.video-controls input, .video-controls select { flex: 1 1 220px; }
.video-link { margin-top: 12px; }
.video-link summary { cursor: pointer; width: fit-content; }
.video-link form { margin-top: 10px; }
.video-card .video-status { margin: 10px 0 0; color: var(--ink); }
.video-status:empty { display: none; }
#video-result { margin-top: 18px; border-top: 1px solid var(--line); padding-top: 16px; }
.video-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.video-sample { min-width: 0; padding: 0; overflow: hidden; background: var(--bg); color: var(--ink);
  border: 1px solid var(--line); border-radius: 9px; font: inherit; cursor: pointer; }
.video-sample:hover, .video-sample:focus-visible { border-color: var(--ok); }
.video-thumb { display: block; width: 100%; aspect-ratio: 16 / 9; overflow: hidden; position: relative; background: #080a09; }
.video-thumb img { position: absolute; width: 300%; max-width: none; height: auto; }
.video-time { display: block; padding: 5px; font-variant-numeric: tabular-nums; }
.video-pages { margin-top: 12px; }
.video-card button:disabled { opacity: .55; cursor: default; }
.video-card :focus-visible { outline: 2px solid var(--ok); outline-offset: 2px; }
.video-dialog { margin: auto; width: min(660px, calc(100% - 24px)); max-height: calc(100% - 24px);
  color: var(--ink); background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: 14px; }
.video-dialog::backdrop { background: rgba(0, 0, 0, .72); }
.video-detail-header { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-bottom: 12px; }
.video-dialog img { display: block; width: 100%; max-height: 46vh; object-fit: contain; background: #080a09; border-radius: 8px; }
.video-dialog .video-form { margin-top: 12px; }
.video-download { display: inline-block; margin-top: 10px; color: var(--ok); }
@media (max-width: 320px) { .video-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
`;

export const VIDEO_CARD_SCRIPT = String.raw`
(() => {
  const byId = (id) => document.getElementById(id);
  const card = byId('cc-video-card');
  if (!card) return;
  const embedded = window.parent !== window;
  const status = byId('video-status');
  const library = byId('video-library');
  const result = byId('video-result');
  const grid = byId('video-grid');
  const dialog = byId('video-detail');
  const next = byId('video-next');
  const previous = byId('video-previous');
  const more = byId('video-more');
  const retry = byId('video-retry');
  let offset = null;
  let loaded = false;
  let busy = false;
  let current = null;
  let attachment = null;
  let connection;
  let sequence = 0;
  const requests = new Map();
  const prefix = 'isymcp-video-' + Math.random().toString(36).slice(2) + '-';

  if (embedded) window.addEventListener('message', (event) => {
    if (event.source !== window.parent || event.data?.jsonrpc !== '2.0') return;
    const message = event.data;
    if (message.method === 'ui/notifications/tool-input' && message.params?.arguments?.tab === 'media') {
      ccNavToTab('cc-media');
    }
    const request = requests.get(message.id);
    if (!request) return;
    requests.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error('ChatGPT no pudo completar la solicitud.'));
    else request.resolve(message.result);
  });

  function rpc(method, params, timeout = 75000) {
    return new Promise((resolve, reject) => {
      const id = prefix + (++sequence);
      const timer = setTimeout(() => {
        requests.delete(id);
        reject(new Error('La conexión con ChatGPT tardó demasiado. Inténtalo de nuevo.'));
      }, timeout);
      requests.set(id, { resolve, reject, timer });
      window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
    });
  }

  function connect() {
    connection ??= rpc('ui/initialize', {
      protocolVersion: '2026-01-26',
      appInfo: { name: 'ISyMCP', version: '1.1.0' }, appCapabilities: {},
    }, 8000).then(() => window.parent.postMessage({
      jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {},
    }, '*')).catch((error) => { connection = undefined; throw error; });
    return connection;
  }

  async function call(action, args) {
    const name = 'isymcp_video_' + action;
    let response;
    if (!embedded) {
      const res = await fetch('/api/control-center/video/' + action, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args),
      });
      if (res.status === 401) throw new Error('Inicia sesión en el panel para ver tus videos.');
      response = await res.json();
    } else if (typeof window.openai?.callTool === 'function') {
      response = await window.openai.callTool(name, args);
    } else {
      await connect();
      response = await rpc('tools/call', { name, arguments: args });
    }
    if (response?.isError) throw new Error(response.content?.[0]?.text || 'No se pudo completar la solicitud.');
    return response;
  }

  function time(seconds, precise = false) {
    const total = Math.floor(seconds);
    const minutes = Math.floor(total / 60);
    const tenth = precise ? Math.floor(seconds * 10) % 10 : 0;
    return minutes + ':' + String(total % 60).padStart(2, '0') + (tenth ? '.' + tenth : '');
  }

  function updateControls() {
    library.disabled = busy || !library.value;
    byId('video-open').disabled = busy || !library.value;
    byId('video-link-form').querySelector('button').disabled = busy;
    more.disabled = retry.disabled = busy;
    previous.disabled = busy || !current || current.start <= 0;
    next.disabled = busy || !current || current.end >= current.duration;
  }

  async function run(message, work) {
    if (busy) return;
    busy = true;
    updateControls();
    status.textContent = message;
    try { await work(); } catch (err) { status.textContent = err.message || 'Inténtalo de nuevo.'; }
    finally { busy = false; updateControls(); }
  }

  function loadLibrary(append = false) {
    retry.hidden = true;
    return run('Cargando tus videos…', async () => {
      try {
        const { structuredContent: data } = await call('library', { offset: append ? offset : 0 });
        if (!append) library.replaceChildren();
        for (const asset of data.assets) library.add(new Option(asset.name, asset.id));
        offset = data.next_offset;
        more.hidden = offset === null;
        loaded = true;
        if (!library.options.length) library.add(new Option('Biblioteca vacía', ''));
        status.textContent = library.value ? '' : 'Aún no hay videos guardados. Registra uno en ISyMCP desde tu equipo.';
      } catch (error) {
        retry.hidden = false;
        if (!library.value) {
          library.replaceChildren(new Option('Biblioteca no disponible', ''));
        }
        throw error;
      }
    });
  }

  function preview(args) {
    return run('Preparando las imágenes…', async () => {
      if (args.start_seconds === undefined) {
        current = null;
        result.hidden = true;
      }
      const { structuredContent: data, _meta } = await call('preview', args);
      if (typeof _meta?.image !== 'string' || !/^[a-z0-9+/]+=*$/i.test(_meta.image)) {
        throw new Error('La vista previa llegó sin imágenes. Inténtalo de nuevo.');
      }
      const sheet = new Image();
      sheet.src = 'data:image/jpeg;base64,' + _meta.image;
      await sheet.decode();
      renderPreview(data, sheet);
      status.textContent = '';
    });
  }

  function renderPreview(data, sheet) {
    current = data;
    byId('video-title').textContent = data.name + ' · ' + time(data.duration);
    byId('video-range').textContent = 'Capturas de ' + time(data.start) + ' a ' + time(data.end);
    grid.replaceChildren();
    for (const sample of data.samples) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'video-sample';
      button.setAttribute('aria-label', 'Ampliar captura de ' + time(sample.timestamp_seconds, true));
      const thumb = document.createElement('span');
      thumb.className = 'video-thumb';
      const image = sheet.cloneNode();
      image.alt = '';
      image.style.left = -(sample.column - 1) * 100 + '%';
      image.style.top = -(sample.row - 1) * 100 + '%';
      thumb.append(image);
      const label = document.createElement('span');
      label.className = 'video-time';
      label.textContent = time(sample.timestamp_seconds, true);
      button.append(thumb, label);
      button.addEventListener('click', () => showDetail(data, sheet, sample));
      grid.append(button);
    }
    result.hidden = false;
  }

  function showDetail(data, sheet, sample) {
    const canvas = document.createElement('canvas');
    const width = sheet.naturalWidth / 3;
    const height = sheet.naturalHeight / 3;
    canvas.width = width;
    canvas.height = height - 24;
    canvas.getContext('2d').drawImage(sheet, (sample.column - 1) * width, (sample.row - 1) * height,
      width, canvas.height, 0, 0, width, canvas.height);
    const image = canvas.toDataURL('image/jpeg', 0.9);
    const label = 'Captura de ' + time(sample.timestamp_seconds, true);
    attachment = { image, label: label + ' de ' + data.name };
    byId('video-detail-title').textContent = label;
    byId('video-detail-image').src = image;
    byId('video-detail-image').alt = label;
    byId('video-download').href = image;
    byId('video-question-form').hidden = !embedded;
    byId('video-question').value = '';
    byId('video-question-status').textContent = '';
    dialog.showModal();
  }

  byId('video-question-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const text = byId('video-question').value.trim();
    if (!text || !attachment) return;
    const submit = event.currentTarget.querySelector('button');
    const feedback = byId('video-question-status');
    submit.disabled = true;
    feedback.textContent = 'Enviando la captura a ChatGPT…';
    const { label, image } = attachment;
    try {
      await connect();
      const response = await rpc('ui/message', {
        role: 'user', content: [
          { type: 'text', text: label + '\n' + text },
          { type: 'image', mimeType: 'image/jpeg', data: image.split(',')[1] },
        ],
      });
      if (response?.isError) throw new Error('No se aceptó la captura.');
      feedback.textContent = 'Captura enviada a ChatGPT.';
    } catch {
      feedback.textContent = 'No se pudo adjuntar la captura aquí. Puedes descargarla y añadirla al chat.';
    } finally { submit.disabled = false; }
  });

  byId('video-library-form').addEventListener('submit', (event) => {
    event.preventDefault();
    if (library.value) preview({ asset_id: library.value });
  });
  byId('video-link-form').addEventListener('submit', (event) => {
    event.preventDefault();
    preview({ url: byId('video-url').value.trim() });
  });
  retry.addEventListener('click', () => loadLibrary());
  more.addEventListener('click', () => loadLibrary(true));
  previous.addEventListener('click', () => preview({ asset_id: current.asset_id, start_seconds: current.previous_start }));
  next.addEventListener('click', () => preview({ asset_id: current.asset_id, start_seconds: current.end }));
  document.querySelector('.cc-subnav button[data-target="cc-media"]')?.addEventListener('click', () => {
    if (!loaded && !busy) loadLibrary();
  });
  byId('video-entry')?.addEventListener('click', () => {
    ccNavToTab('cc-media');
    byId('video-card-heading').focus();
  });
  if (embedded && typeof window.openai?.callTool !== 'function') void connect().catch(() => {});
  if (window.openai?.toolInput?.tab === 'media') ccNavToTab('cc-media');
})();
`;
