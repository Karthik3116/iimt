import { origins } from './origins.js';

export async function health(name, timeout) {
  try {
    const response = await fetch(origins[name] + '/health/ready', {
      signal: AbortSignal.timeout(timeout), redirect: 'error', cache: 'no-store'
    });
    if (!response.ok) return null;
    const data = await response.json();
    return data.ready === true ? data : null;
  } catch {
    return null;
  }
}

// Works from Vercel without database credentials and from the browser
// when Vercel itself is unreachable. Never forward user headers or bodies.
export async function discoverBackend(first) {
  const status = await health(first, 15000);
  if (status) {
    if (Object.hasOwn(origins, status.active)) return status.active;
    return first;
  }
  const other = first === 'primary' ? 'secondary' : 'primary';
  const backup = await health(other, 55000);
  if (!backup) return null;
  if (backup.active === first) {
    try {
      // The standby verifies the outage independently before updating MongoDB.
      await fetch(origins[other] + '/health/takeover', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000)
      });
    } catch { /* The verified backup can still serve this request. */ }
  }
  return other;
}
