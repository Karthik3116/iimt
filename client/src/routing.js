import { origins } from './origins.js';
import { discoverBackend, health } from './backendHealth.js';

function remember(active) {
  try { localStorage.setItem('iimt_backend', active); } catch { /* storage disabled */ }
  return active;
}

export function installRouting(axios, base = origins.primary) {
  let selected;
  let pending;
  async function lookup(failed, login) {
    let preferred = base === origins.secondary ? 'secondary' : 'primary';
    try {
      const cached = localStorage.getItem('iimt_backend');
      if (Object.hasOwn(origins, cached)) preferred = cached;
    } catch { /* private mode */ }
    try {
      const response = await fetch('/api/backend', failed ? {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ failed }), signal: AbortSignal.timeout(login ? 3500 : 12000)
      } : { signal: AbortSignal.timeout(login ? 2500 : 6000) });
      if (response.ok) {
        const { active } = await response.json();
        if (Object.hasOwn(origins, active)) {
          if (!login) return remember(active);
          preferred = active;
        }
      }
    } catch { /* Keep the last known route during a resolver outage. */ }
    if (login && failed) {
      // A healthy /health/ready does not guarantee that the login endpoint works.
      const alternate = failed === 'primary' ? 'secondary' : 'primary';
      return await health(alternate, 12000) ? remember(alternate) : failed;
    }
    if (login || failed) {
      const active = await discoverBackend(login ? preferred : failed, login);
      return active ? remember(active) : failed || preferred;
    }
    return preferred;
  }

  function select(failed, login) {
    pending ??= lookup(failed, login).then(active => {
      selected = active;
      return active;
    }).finally(() => { pending = undefined; });
    return pending;
  }

  axios.interceptors.request.use(async config => {
    if (!config.url?.startsWith(base + '/api/')) return config;
    config.isLogin = /\/api\/(auth\/google|admin\/session)$/.test(config.url);
    config.backend = await (pending || selected || select(undefined, config.isLogin));
    config.url = config.url.replace(base, origins[config.backend]);
    // The backend can wake a standby relay before fetching attendance.
    config.timeout ||= config.isLogin ? 15000 : config.url.endsWith('/api/attendance/fetch') ? 180000 : 90000;
    return config;
  });
  axios.interceptors.response.use(response => {
    if (response.config.backend && typeof response.data === 'string' && /^\s*</.test(response.data)) {
      throw Object.assign(new Error('Backend returned HTML'), { config: response.config });
    }
    return response;
  });
  axios.interceptors.response.use(undefined, async error => {
    const config = error.config;
    const failed = config?.backend;
    if (config?.isLogin && error.response?.status < 500) throw error;
    // A student hitting their own quota does not indicate a backend outage.
    if (error.response?.status === 429 && error.response.data?.source === 'rate-limit') throw error;
    // Let Network Probe pause on its own rate limit without reporting an outage.
    if (config?.url?.endsWith('/api/admin/routing-status') && error.response?.status === 429) throw error;
    if (!failed || config.retried || ['olt-relay', 'mess-menu'].includes(error.response?.data?.source) || axios.isCancel(error) ||
        (error.response && error.response.status < 500 && ![403, 429].includes(error.response.status))) throw error;
    // A slow request may fail after a sibling already switched servers.
    const next = selected === failed ? await select(failed, config.isLogin) : selected;
    // Avoid duplicating inserts or sending mail twice after an ambiguous failure.
    if (next === failed || /\/api\/(feedback|analytics|admin\/mhe-watch\/(run|test-mail))$/.test(config.url)) throw error;
    return axios({ ...config, url: config.url.replace(origins[failed], base), retried: true });
  });
}
