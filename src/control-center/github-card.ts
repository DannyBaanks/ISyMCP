export const GITHUB_CARD_HTML = `
<div class="cc-card github-card" id="cc-github-card">
  <header class="github-header">
    <div>
      <h3>Mis repositorios de GitHub</h3>
      <p id="github-account">Consulta los cambios propuestos y el resultado de sus pruebas.</p>
    </div>
    <button class="btn btn-go" id="github-connect" type="button">Conectar con GitHub</button>
  </header>
  <p class="github-status" id="github-status" role="status"></p>
  <details id="github-connect-help">
    <summary>Cómo configurar una cuenta</summary>
    <p>En tu equipo, ejecuta <code>isymcp github tokens wizard</code> para conectar una cuenta al perfil de ISyMCP. Usa una credencial con acceso a los repositorios que quieres consultar.</p>
  </details>
  <div class="github-browser" id="github-browser" hidden>
    <aside aria-label="Repositorios">
      <form id="github-search-form">
        <label for="github-search">Buscar repositorio</label>
        <input type="search" id="github-search" autocomplete="off" placeholder="Nombre o dueño/repositorio" maxlength="140">
        <button class="btn" id="github-open-exact" type="submit" hidden>Abrir repositorio</button>
      </form>
      <p class="github-empty" id="github-no-repos" hidden></p>
      <ul class="github-list" id="github-repositories"></ul>
      <button class="btn" id="github-more-repos" type="button" hidden>Cargar más repositorios</button>
    </aside>
    <div class="github-work" id="github-work" hidden>
      <section aria-labelledby="github-repository-title">
        <div class="github-header">
          <div>
            <h4 id="github-repository-title" tabindex="-1"></h4>
            <p>Cambios propuestos</p>
          </div>
          <label for="github-state" class="github-filter">Estado
            <select id="github-state"><option value="open">Abiertos</option><option value="closed">Cerrados</option><option value="all">Todos</option></select>
          </label>
        </div>
        <p class="github-empty" id="github-no-pulls" hidden></p>
        <ul class="github-list" id="github-pulls"></ul>
        <button class="btn" id="github-more-pulls" type="button" hidden>Cargar más cambios</button>
      </section>
      <section class="github-detail" id="github-detail" aria-labelledby="github-pull-title" hidden>
        <div class="github-header">
          <div>
            <h4 id="github-pull-title" tabindex="-1"></h4>
            <p id="github-pull-context"></p>
          </div>
          <a class="btn" id="github-upstream" target="_blank" rel="noopener noreferrer">Abrir en GitHub</a>
        </div>
        <p id="github-merge"></p>
        <details open>
          <summary>Pruebas <span id="github-check-count"></span></summary>
          <p class="github-notice" id="github-check-errors"></p>
          <ul class="github-list" id="github-checks"></ul>
        </details>
        <details open>
          <summary>Revisiones <span id="github-review-count"></span></summary>
          <p class="github-notice" id="github-review-errors"></p>
          <ul class="github-list" id="github-reviews"></ul>
        </details>
        <details>
          <summary>Archivos modificados <span id="github-file-count"></span></summary>
          <p class="github-notice" id="github-file-errors"></p>
          <ul class="github-list" id="github-files"></ul>
        </details>
      </section>
    </div>
  </div>
</div>
`;

export const GITHUB_CARD_STYLE = `
.github-card { max-width: 1120px; }
.github-card [hidden] { display: none !important; }
.github-card h3, .github-card h4 { margin: 0; color: var(--ink); font: 650 18px/1.3 var(--sans); overflow-wrap: anywhere; }
.github-card h4 { font-size: 16px; }
.github-card .btn { font-family: var(--sans); white-space: normal; text-decoration: none; line-height: 1.35; }
.github-card .btn:disabled { opacity: .52; cursor: default; }
.github-card :focus-visible { outline: 2px solid var(--ok); outline-offset: 2px; }
.github-header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 10px; }
.github-header p { margin: 4px 0 0; overflow-wrap: anywhere; }
.github-card .github-status { margin: 12px 0 0; color: var(--ink); }
.github-status:empty, .github-notice:empty { display: none; }
.github-browser { display: grid; grid-template-columns: minmax(165px, .8fr) minmax(0, 1.6fr); gap: 14px; margin-top: 16px; }
.github-browser aside, .github-work { min-width: 0; }
.github-browser aside { background: var(--bg); padding: 12px; border-radius: 10px; align-self: start; border: 1px solid var(--line); }
.github-browser label { display: grid; gap: 5px; color: var(--ink); margin: 0; }
.github-browser input, .github-browser select {
  min-width: 0; padding: 7px 9px; color: var(--ink); font: inherit; border: 1px solid var(--line);
  border-radius: 7px; background: var(--bg);
}
#github-search-form { display: grid; gap: 7px; }
#github-open-exact { justify-self: start; }
.github-list { margin: 8px 0; padding: 0; list-style: none; }
.github-list > li { border-bottom: 1px solid var(--line); padding: 7px 0; min-width: 0; overflow-wrap: anywhere; }
.github-list button { display: grid; gap: 3px; width: 100%; text-align: left; background: transparent; color: var(--ink);
  font: inherit; border: 1px solid transparent; border-radius: 7px; padding: 7px 5px; cursor: pointer; overflow-wrap: anywhere; }
.github-list button:hover, .github-list button[aria-current="true"] { border-color: var(--line); background: var(--panel); }
.github-list .github-item-meta, .github-card .github-notice { color: var(--mute); font-size: 13px; }
.github-list .github-good { color: var(--ok); }
.github-list .github-attention { color: var(--warn); }
.github-detail { margin-top: 16px; padding: 13px; border: 1px solid var(--line); border-radius: 10px; }
.github-detail details { border-top: 1px solid var(--line); padding-top: 8px; margin-top: 10px; }
.github-detail summary { cursor: pointer; font-weight: 600; }
.github-detail summary span { color: var(--mute); font-weight: 400; }
@media (max-width: 650px) { .github-browser { grid-template-columns: minmax(0, 1fr); } }
`;

export const GITHUB_CARD_SCRIPT = String.raw`
(() => {
  const get = (id) => document.getElementById(id);
  const card = get('cc-github-card');
  if (!card) return;
  const status = get('github-status');
  const search = get('github-search');
  const detail = get('github-detail');
  const state = get('github-state');
  const moreRepos = get('github-more-repos');
  const morePulls = get('github-more-pulls');
  let connection = null;
  let repositories = [];
  let nextRepoPage = null;
  let pulls = [];
  let nextPullPage = null;
  let activeRepo = '';
  let activePull = null;
  let busy = false;

  const call = async (view, args = {}) => {
    const reply = await ccApp.call('isymcp_github_explore', {
      request: { view, ...args, ...(view === 'connect' ? {} : { connection }) },
    }, '/api/control-center/github');
    if (!reply?._meta?.github) throw new Error('No se recibió la información de GitHub.');
    return reply._meta.github;
  };

  async function run(message, work) {
    if (busy) return;
    busy = true;
    card.setAttribute('aria-busy', 'true');
    status.textContent = message;
    const controls = Array.from(card.querySelectorAll('button, select, input')).filter((element) => !element.disabled);
    controls.forEach((element) => { element.disabled = true; });
    try {
      await work();
      status.textContent = '';
    } catch (error) {
      status.textContent = error?.message || 'Inténtalo de nuevo.';
    } finally {
      busy = false;
      controls.forEach((element) => { element.disabled = false; });
      card.removeAttribute('aria-busy');
    }
  }

  function selectedRow(list, key) {
    for (const button of list.querySelectorAll('button')) {
      if (button.dataset.key === String(key)) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
    }
  }

  function listButton(key, title, description, action) {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.key = key;
    const name = document.createElement('strong');
    name.textContent = title;
    button.append(name);
    if (description) {
      const text = document.createElement('span');
      text.className = 'github-item-meta';
      text.textContent = description;
      button.append(text);
    }
    button.addEventListener('click', action);
    li.append(button);
    return li;
  }

  function renderRepositories() {
    const term = search.value.trim().toLowerCase();
    const filtered = repositories.filter((repo) => repo.name.toLowerCase().includes(term));
    const list = get('github-repositories');
    list.replaceChildren(...filtered.map((repo) => listButton(repo.name, repo.name,
      [repo.private ? 'Privado' : '', repo.description].filter(Boolean).join(' · '), () => openRepository(repo.name))));
    selectedRow(list, activeRepo);
    const empty = get('github-no-repos');
    empty.hidden = filtered.length > 0;
    empty.textContent = term ? 'No hay coincidencias entre los repositorios cargados.' : 'Esta cuenta no tiene repositorios en la lista.';
    get('github-open-exact').hidden = !/^[\w-]+\/[\w.-]+$/.test(term);
    moreRepos.hidden = nextRepoPage === null;
  }

  async function loadRepositories(page = 1) {
    const data = await call('repositories', { page });
    if (page === 1) repositories = [];
    const known = new Set(repositories.map((repo) => repo.name));
    repositories.push(...data.repositories.filter((repo) => !known.has(repo.name)));
    nextRepoPage = data.next_page;
    renderRepositories();
  }

  function connect() {
    return run('Comprobando la cuenta de GitHub…', async () => {
      connection = null;
      activeRepo = '';
      activePull = null;
      get('github-account').textContent = 'Comprobando la conexión…';
      get('github-browser').hidden = true;
      get('github-connect-help').hidden = false;
      get('github-work').hidden = true;
      detail.hidden = true;
      search.value = '';
      try {
        const data = await call('connect');
        connection = data.connection;
        get('github-account').textContent = 'Cuenta verificada · @' + data.login;
        get('github-connect').textContent = 'Volver a conectar';
        get('github-connect-help').hidden = true;
      } catch (error) {
        get('github-account').textContent = 'Conexión sin verificar';
        throw error;
      }
      await loadRepositories();
      get('github-browser').hidden = false;
    });
  }

  const pullLabel = { open: 'Abierto', closed: 'Cerrado', merged: 'Integrado', draft: 'Borrador' };
  const reviewLabel = { APPROVED: 'Aprobado', CHANGES_REQUESTED: 'Pide cambios', COMMENTED: 'Comentario',
    DISMISSED: 'Revisión descartada', PENDING: 'Pendiente' };

  function renderPulls() {
    const list = get('github-pulls');
    list.replaceChildren(...pulls.map((item) => listButton(item.number, '#' + item.number + ' ' + item.title,
      [pullLabel[item.state] || item.state, item.author && '@' + item.author].filter(Boolean).join(' · '),
      () => openPull(item.number))));
    selectedRow(list, activePull);
    const empty = get('github-no-pulls');
    empty.hidden = pulls.length > 0;
    empty.textContent = 'No hay cambios propuestos con este filtro.';
    morePulls.hidden = nextPullPage === null;
  }

  async function loadPulls(page = 1) {
    if (page === 1) {
      pulls = [];
      activePull = null;
      nextPullPage = null;
      detail.hidden = true;
      get('github-no-pulls').hidden = true;
      get('github-pulls').replaceChildren();
      morePulls.hidden = true;
    }
    const data = await call('pulls', { repository: activeRepo, page, state: state.value });
    const known = new Set(pulls.map((pull) => pull.number));
    pulls.push(...data.pulls.filter((pull) => !known.has(pull.number)));
    nextPullPage = data.next_page;
    renderPulls();
  }

  function openRepository(repo) {
    return run('Buscando los cambios propuestos…', async () => {
      activeRepo = repo;
      selectedRow(get('github-repositories'), repo);
      get('github-repository-title').textContent = repo;
      get('github-work').hidden = false;
      await loadPulls();
      get('github-repository-title').focus();
    });
  }

  function checkLabel(check) {
    const status = check.conclusion || check.status;
    if (status === 'success') return ['Superada', 'github-good'];
    if (['failure', 'error', 'timed_out', 'action_required', 'startup_failure', 'cancelled', 'stale'].includes(status)) {
      const labels = { error: 'Error', cancelled: 'Cancelada', action_required: 'Requiere atención', stale: 'Caducada', timed_out: 'Tiempo agotado' };
      return [labels[status] || 'Falló', 'github-attention'];
    }
    if (status === 'skipped' || status === 'neutral') return [status === 'skipped' ? 'Omitida' : 'Neutral', ''];
    return [status === 'in_progress' ? 'En curso' : 'Pendiente', ''];
  }

  function renderDetailSection(name, section, caption, rows) {
    const list = get('github-' + name);
    list.replaceChildren();
    for (const item of section.items) {
      const row = document.createElement('li');
      const [title, description, tone] = rows(item);
      const label = document.createElement('strong');
      label.textContent = title;
      const meta = document.createElement('span');
      meta.className = 'github-item-meta ' + (tone || '');
      meta.textContent = description ? ' · ' + description : '';
      row.append(label, meta);
      list.append(row);
    }
    get('github-' + caption + '-count').textContent = section.items.length ? '· ' + section.items.length : '';
    const errors = section.errors || (section.error ? [section.error] : []);
    const notice = get('github-' + caption + '-errors');
    const messages = [...errors];
    if (section.has_more) messages.push('Hay más resultados en GitHub.');
    if (!messages.length && !section.items.length) messages.push('Todavía no hay resultados.');
    notice.textContent = messages.join(' ');
  }

  function openPull(number) {
    return run('Cargando revisiones, archivos y pruebas…', async () => {
      activePull = number;
      selectedRow(get('github-pulls'), number);
      detail.hidden = true;
      const data = await call('pull', { repository: activeRepo, number });
      const pull = data.pull;
      get('github-pull-title').textContent = '#' + pull.number + ' ' + pull.title;
      get('github-pull-context').textContent = [pullLabel[pull.state] || pull.state,
        pull.author && '@' + pull.author, pull.from + ' → ' + pull.to].filter(Boolean).join(' · ');
      get('github-upstream').href = 'https://github.com/' + activeRepo.split('/').map(encodeURIComponent).join('/') + '/pull/' + number;
      const merge = get('github-merge');
      merge.textContent = '';
      if (pull.state === 'open') {
        if (pull.mergeable_state === 'dirty') merge.textContent = 'GitHub detectó un conflicto al integrar este cambio.';
        else if (pull.mergeable_state === 'blocked') merge.textContent = 'GitHub indica que el cambio aún tiene requisitos pendientes.';
        else if (pull.mergeable === null) merge.textContent = 'GitHub todavía está calculando si el cambio se puede integrar.';
      }
      renderDetailSection('checks', data.checks, 'check', (check) => [check.name, ...checkLabel(check)]);
      renderDetailSection('reviews', data.reviews, 'review', (review) => [
        review.author ? '@' + review.author : 'Cuenta no disponible', reviewLabel[review.state] || review.state,
        review.state === 'APPROVED' ? 'github-good' : review.state === 'CHANGES_REQUESTED' ? 'github-attention' : '',
      ]);
      renderDetailSection('files', data.files, 'file', (file) => [file.name, '+' + file.additions + ' / −' + file.deletions]);
      if (pull.changed_files > data.files.items.length && !data.files.error) {
        get('github-file-count').textContent = '· ' + data.files.items.length + ' de ' + pull.changed_files;
      }
      detail.hidden = false;
      get('github-pull-title').focus();
    });
  }

  get('github-connect').addEventListener('click', connect);
  search.addEventListener('input', renderRepositories);
  get('github-search-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const repo = search.value.trim();
    if (/^[\w-]+\/[\w.-]+$/.test(repo)) openRepository(repo);
  });
  moreRepos.addEventListener('click', () => {
    if (nextRepoPage !== null) run('Cargando más repositorios…', () => loadRepositories(nextRepoPage));
  });
  morePulls.addEventListener('click', () => {
    if (nextPullPage !== null) run('Cargando más cambios…', () => loadPulls(nextPullPage));
  });
  state.addEventListener('change', () => run('Buscando los cambios propuestos…', () => loadPulls()));
})();
`;
