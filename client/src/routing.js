import { origins } from './origins.js';
import { discoverBackend } from './backendHealth.js';

function remember(active) {
  try { localStorage.setItem('iimt_backend', active); } catch { /* storage disabled */ }
  return active;
}

export function installRouting(axios) {
  let selected;
  let pending;
  async function lookup(failed) {
    try {
      const response = await fetch('/api/backend', failed ? {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ failed }), signal: AbortSignal.timeout(89000)
      } : { signal: AbortSignal.timeout(6000) });
      if (response.ok) {
        const { active } = await response.json();
        if (Object.hasOwn(origins, active)) return remember(active);
      }
    } catch { /* Keep the last known route during a resolver outage. */ }
    if (failed) {
      const active = await discoverBackend(failed);
      return active ? remember(active) : failed;
    }
    try { if (localStorage.getItem('iimt_backend') === 'secondary') return 'secondary'; } catch { /* private mode */ }
    return 'primary';
  }

  function select(failed) {
    pending ??= lookup(failed).then(active => {
      selected = active;
      return active;
    }).finally(() => { pending = undefined; });
    return pending;
  }

  axios.interceptors.request.use(async config => {
    if (!config.url?.startsWith(origins.primary + '/api/')) return config;
    config.backend = await (pending || selected || select());
    config.url = config.url.replace(origins.primary, origins[config.backend]);
    // The backend can wake a standby relay before fetching attendance.
    config.timeout ||= config.url.endsWith('/api/attendance/fetch') ? 180000 : 90000;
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
    if (!failed || config.retried || error.response?.data?.source === 'olt-relay' || axios.isCancel(error) ||
        (error.response && error.response.status < 500 && ![403, 429].includes(error.response.status))) throw error;
    // A slow request may fail after a sibling already switched servers.
    const next = selected === failed ? await select(failed) : selected;
    // Avoid duplicating inserts or sending mail twice after an ambiguous failure.
    if (next === failed || /\/api\/(feedback|analytics|admin\/mhe-watch\/(run|test-mail))$/.test(config.url)) throw error;
    return axios({ ...config, url: config.url.replace(origins[failed], origins.primary), retried: true });
  });
}
