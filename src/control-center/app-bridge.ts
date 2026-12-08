export const CONTROL_CENTER_APP_BRIDGE = String.raw`
const ccApp = (() => {
  const embedded = window.parent !== window;
  let connection;
  let sequence = 0;
  const requests = new Map();
  const prefix = 'isymcp-control-' + Math.random().toString(36).slice(2) + '-';

  if (embedded) window.addEventListener('message', (event) => {
    if (event.source !== window.parent || event.data?.jsonrpc !== '2.0') return;
    const message = event.data;
    if (message.method === 'ui/notifications/tool-input') activateTab(message.params?.arguments?.tab);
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

  async function call(name, args, path) {
    let response;
    if (!embedded) {
      const res = await fetch(path, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args),
      });
      if (res.status === 401) throw new Error('Inicia sesión en el panel para continuar.');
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


  function activateTab(tab) {
    if (tab === 'media' || tab === 'github') ccNavToTab('cc-' + tab);
  }

  function start() {
    if (embedded && typeof window.openai?.callTool !== 'function') void connect().catch(() => {});
    activateTab(window.openai?.toolInput?.tab);
  }

  return { embedded, connect, rpc, call, start };
})();
`;
