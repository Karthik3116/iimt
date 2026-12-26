import { origins } from './origins.js';

export function installRouting(axios) {
  let selection;
  const checks = new Map();
  async function lookup(failed) {
    try {
      const response = await fetch('/api/backend', failed ? {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ failed }), signal: AbortSignal.timeout(89000)
      } : { signal: AbortSignal.timeout(6000) });
      const { active } = await response.json();
      if (Object.hasOwn(origins, active)) {
        try { localStorage.setItem('iimt_backend', active); } catch { /* storage disabled */ }
        return active;
      }
    } catch { /* Keep the last known route during a resolver outage. */ }
    if (failed) return failed;
    try { if (localStorage.getItem('iimt_backend') === 'secondary') return 'secondary'; } catch { /* private mode */ }
    return 'primary';
  }

  axios.interceptors.request.use(async config => {
    if (!config.url?.startsWith(origins.primary + '/api/')) return config;
    selection ??= lookup();
    config.backend = await selection;
    config.url = config.url.replace(origins.primary, origins[config.backend]);
    config.timeout ||= 90000;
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
    if (!failed || config.retried || axios.isCancel(error) ||
        (error.response && error.response.status < 500 && error.response.status !== 403)) throw error;
    if (!checks.has(failed)) {
      selection = lookup(failed).finally(() => checks.delete(failed));
      checks.set(failed, selection);
    }
    const next = await checks.get(failed);
    // Avoid duplicating inserts or sending mail twice after an ambiguous failure.
    if (next === failed || /\/api\/(feedback|analytics|admin\/mhe-watch\/(run|test-mail))$/.test(config.url)) throw error;
    return axios({ ...config, url: config.url.replace(origins[failed], origins.primary), retried: true });
  });
}
