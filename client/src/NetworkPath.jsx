import { useCallback, useEffect, useRef, useState } from 'react';
import axios from 'axios';
import {
  AlertCircle, Box, Clock, Database, Globe, Loader2, Monitor, Network, Pause,
  Play, Radio, Server, Split
} from 'lucide-react';
import { API_BASE_URL } from './config';
import './networkPath.css';

const roles = ['primary', 'secondary'];
const roleNames = { primary: 'Primary', secondary: 'Secondary', standalone: 'Standalone' };

function time(value) {
  return new Date(value).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' });
}

function healthLabel(info) {
  if (info?.suspended) return 'Suspended';
  if (info?.timedOut) return 'Timed out';
  if (info?.httpStatus === 429) return 'Rate limited';
  if (info?.reachable === false && info.httpStatus) return 'Not ready';
  if (info?.reachable === false) return 'Unreachable';
  if (info?.self) return 'Serving';
  return info?.reachable ? 'Reachable' : 'Not checked';
}

function Link({ on }) {
  return <div aria-hidden="true" className={'net-link' + (on ? ' net-on' : '')} />;
}

function Node({ icon: Icon, label, note, on, down }) {
  return (
    <div className={'net-node' + (on ? ' net-on' : down ? ' net-down' : '')}>
      <Icon size={18} aria-hidden="true" />
      <div><strong>{label}</strong><small>{note}</small></div>
    </div>
  );
}

function Fork({ name, icon, role, health, enabled }) {
  const paths = ['M50 0 V10 H25 V24', 'M50 0 V10 H75 V24'];
  const wires = (reverse) => (
    <svg viewBox="0 0 100 24" preserveAspectRatio="none" aria-hidden="true"
      className={reverse ? 'net-wire net-merge' : 'net-wire'}>
      {paths.map(d => <path key={d} d={d} />)}
      {enabled && <path className="net-wire-on" d={paths[roles.indexOf(role)]} />}
    </svg>
  );
  return (
    <>
      {wires(false)}
      <div className="net-pair">
        {roles.map(key => {
          const info = health?.[key];
          const selected = role === key;
          const down = info?.reachable === false;
          const note = selected && !down && !info?.timedOut ? 'Selected' : healthLabel(info);
          return <Node key={key} icon={icon} on={enabled && selected} down={down}
            label={roleNames[key] + ' ' + name} note={note} />;
        })}
      </div>
      {wires(true)}
    </>
  );
}

export default function NetworkPath({ routing, stale, live }) {
  const api = routing?.servingInstance || routing?.activeBackend;
  const relay = routing?.activeDocker;
  const current = !!routing && !stale;
  const apiOn = current && (roles.includes(api) || api === 'standalone') && routing.backendHealth?.[api]?.reachable !== false;
  const dbOn = apiOn && routing.mongo?.connected;
  const relayOn = dbOn && roles.includes(relay) && routing.dockerHealth?.[relay]?.reachable !== false;
  const last = routing?.olt?.lastFetch;
  const lastNote = last && last.role === relay
    ? 'Last fetch ' + (last.success ? 'succeeded' : 'failed') + ' · ' + time(last.at)
    : 'No fetch recorded on this route';
  return (
    <section className="ap-panel net-map" aria-label="Selected network path">
      <div className="ap-ph">
        <h3><Network size={18} />Network path</h3>
        <span role="status" className={current && live ? 'net-badge net-live' : 'net-badge'}>
          {stale ? (routing ? 'Stale data' : 'Unavailable') : !routing ? 'Connecting…' : live ? 'Live · 10s' : 'Paused'}
        </span>
      </div>
      <div className="net-tree">
        <Node icon={Monitor} label="React Frontend" note="Vercel" on={current} />
        <Link on={apiOn} />
        <div className="net-switch"><Split size={14} /> Backend Selection</div>
        {api === 'standalone' ? (
          <>
            <Link on={apiOn} />
            <Node icon={Server} label="Standalone API" note="Selected" on={apiOn} />
            <Link on={apiOn} />
          </>
        ) : <Fork name="API" icon={Server} role={api} health={routing?.backendHealth} enabled={apiOn} />}
        <Node icon={Database} label="Shared MongoDB" on={dbOn} down={current && !routing.mongo?.connected}
          note={!current ? 'Unknown' : routing.mongo?.connected ? 'Connected' : 'Unavailable'} />
        <Link on={dbOn} />
        <div className="net-switch"><Split size={14} /> Docker Relay Selection</div>
        <Fork name="Docker" icon={Box} role={relay} health={routing?.dockerHealth} enabled={relayOn} />
        <Node icon={Globe} label="IIM Trichy OLT" note={lastNote} on={relayOn} />
      </div>
      <p className="net-key">Green shows the selected path. OLT results come from actual attendance fetches.</p>
    </section>
  );
}

function ServicePanel({ title, icon: Icon, urls, health, selected, children }) {
  return (
    <section className="ap-panel net-services" aria-label={title}>
      <div className="ap-ph">
        <h3><Icon size={18} />{title}</h3>
      </div>
      {roles.map(role => {
        const info = health?.[role];
        const tone = info?.reachable === false ? 'net-failed' : info?.reachable ? 'net-ok' : '';
        const metrics = [
          info?.httpStatus && 'HTTP ' + info.httpStatus,
          Number.isFinite(info?.latencyMs) && info.latencyMs + ' ms',
          info?.attempts > 1 && info.attempts + ' attempts',
          info?.checkedAt && time(info.checkedAt)
        ].filter(Boolean);
        return (
          <div className="net-service" key={role}>
            <div className="net-service-head">
              <strong>{roleNames[role]}{role === selected && <span> · Selected</span>}</strong>
              <span className={`net-badge ${tone}`}>{healthLabel(info)}</span>
            </div>
            <div className="net-host">{urls?.[role]?.replace(/^https?:\/\//, '') || '—'}</div>
            {metrics.length > 0 && <div className="net-metrics">{metrics.join(' · ')}</div>}
          </div>
        );
      })}
      <p className="net-key">{children}</p>
    </section>
  );
}

export function NetworkProbe({ password }) {
  const [routing, setRouting] = useState(null);
  const [error, setError] = useState('');
  const [live, setLive] = useState(true);
  const [busy, setBusy] = useState('');
  const request = useRef(null);

  const refresh = useCallback(async (probe = false) => {
    if (request.current || document.hidden) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(probe ? 'probe' : 'refresh');
    try {
      const { data } = await axios.post(`${API_BASE_URL}/api/admin/routing-status`, { password, probe }, {
        // Manual checks allow Render to wake sleeping services. Passive reads stay quick.
        signal: controller.signal, timeout: probe ? 85000 : 12000
      });
      if (controller.signal.aborted) return;
      if (!data?.checkedAt || !(data.servingInstance || data.activeBackend)) {
        throw new Error('Unexpected routing response');
      }
      setRouting(data);
      setError('');
    } catch (err) {
      if (controller.signal.aborted) return;
      const status = err.response?.status;
      if (status === 401 || status === 429) setLive(false);
      setError(status === 401 ? 'Admin access expired. Log out and sign in again.' :
        status === 429 ? 'Too many checks. Wait a moment before resuming.' :
        'Could not refresh the network path. Try again with Probe Now.');
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy('');
      }
    }
  }, [password]);

  useEffect(() => () => {
    request.current?.abort();
    request.current = null;
  }, []);

  useEffect(() => {
    if (!live) return;
    // Passive reads use existing observations. Only the button requests standby checks.
    const read = () => refresh();
    const initial = setTimeout(read, 0);
    const interval = setInterval(read, 10000);
    document.addEventListener('visibilitychange', read);
    return () => {
      clearTimeout(initial);
      clearInterval(interval);
      document.removeEventListener('visibilitychange', read);
    };
  }, [live, refresh]);

  const api = routing?.servingInstance || routing?.activeBackend;
  const saved = routing?.storedActiveBackend;
  return (
    <div className="net-probe">
      <div className="net-toolbar">
        <span><Clock size={16} />{routing ? 'Updated ' + time(routing.checkedAt) + ' IST' : 'Waiting for route data'}</span>
        <div className="net-actions">
          <button className="ap-btn" onClick={() => setLive(value => !value)}>
            {live ? <Pause size={15} /> : <Play size={15} />}{live ? 'Pause' : 'Resume'}
          </button>
          <button className="ap-btn dark" onClick={() => refresh(true)} disabled={!!busy}>
            {busy === 'probe' ? <Loader2 size={17} className="ap-spin" /> : <Radio size={17} />}
            {busy === 'probe' ? 'Probing…' : 'Probe Now'}
          </button>
        </div>
      </div>
      {error && <div role="alert" className="ap-alert err"><AlertCircle size={18} />{error}</div>}
      <div className="net-grid">
        <NetworkPath routing={routing} stale={!!error} live={live} />
        <div className="net-details">
          <ServicePanel title="API backends" icon={Server} urls={routing?.backendUrls}
            health={routing?.backendHealth} selected={api}>
            {saved ? 'Saved route in MongoDB · ' + roleNames[saved] :
              'The path follows the API that answered this request.'}
            {saved && api !== saved && ' The serving API differs from the saved route.'}
          </ServicePanel>
          <ServicePanel title="Docker relays" icon={Box} urls={routing?.dockerUrls}
            health={routing?.dockerHealth} selected={routing?.activeDocker}>
            {busy === 'probe' ? 'Checking both relays and the standby API. Sleeping services may take about a minute.' :
              'Probe Now checks both relays and the standby API without switching routes or signing in to OLT.'}
          </ServicePanel>
        </div>
      </div>
    </div>
  );
}
