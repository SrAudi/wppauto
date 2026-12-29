/**
 * api.js — Helper de fetch para a REST API (variável global window.api).
 * Usa URLs relativas (mesma origem) para funcionar em qualquer IP da LAN.
 */

window.api = async function (path, opts = {}) {
  const isFormData = opts.body instanceof FormData;
  const headers = isFormData
    ? { ...(opts.headers || {}) }
    : { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  const config = { credentials: 'same-origin', ...opts, headers };
  if (config.body && !isFormData && typeof config.body !== 'string') {
    config.body = JSON.stringify(config.body);
  }
  const res = await fetch(path, config);
  const contentType = res.headers && typeof res.headers.get === 'function'
    ? String(res.headers.get('content-type') || '').toLowerCase()
    : '';
  let data = {};
  let jsonParseFailed = false;
  if (res.status !== 204) {
    try {
      data = await res.json();
    } catch (e) {
      data = {};
      jsonParseFailed = true;
    }
  }
  if (!res.ok) {
    if (
      res.status === 401
      && typeof window !== 'undefined'
      && window.location
      && typeof window.location.pathname === 'string'
      && !window.location.pathname.endsWith('login.html')
    ) {
      if (typeof window.location.replace === 'function') {
        window.location.replace('/login.html');
      } else {
        window.location.href = '/login.html';
      }
    }
    const err = new Error(data.message || `Erro ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  if (res.status !== 204 && (contentType.includes('text/html') || jsonParseFailed)) {
    const err = new Error('Resposta inválida da API (servidor desatualizado ou rota indisponível). Recarregue a página ou reinicie o servidor.');
    err.status = res.status;
    throw err;
  }
  return data;
};
