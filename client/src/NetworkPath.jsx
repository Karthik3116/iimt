import { Box, Database, Globe, Monitor, Server, Split } from 'lucide-react';
import './networkPath.css';

const roles = ['primary', 'secondary'];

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
          const note = info?.suspended ? 'Suspended' : down ? 'Unreachable' :
            selected ? 'Selected' : info?.reachable ? 'Ready' : 'Not checked';
          return <Node key={key} icon={icon} on={enabled && selected} down={down}
            label={(key === 'primary' ? 'Primary ' : 'Secondary ') + name} note={note} />;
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
  const apiOn = current && roles.includes(api) && routing.backendHealth?.[api]?.reachable !== false;
  const dbOn = apiOn && routing.mongo?.connected;
  const relayOn = dbOn && roles.includes(relay) && routing.dockerHealth?.[relay]?.reachable !== false;
  const last = routing?.olt?.lastFetch;
  const lastNote = last && last.role === relay
    ? 'Last fetch ' + (last.success ? 'succeeded' : 'failed') + ' · ' + new Date(last.at).toLocaleTimeString()
    : 'Attendance destination';
  return (
    <section className="adm-flow-card net-map" aria-label="Selected network path">
      <div className="net-head">
        <strong>Network path</strong>
        <span role="status" className={current && live ? 'net-live' : ''}>
          {stale ? 'Stale data' : !routing ? 'Connecting…' : live ? 'Live · 10s' : 'Paused'}
        </span>
      </div>
      <div className="net-tree">
        <Node icon={Monitor} label="React Frontend" note="Vercel" on={current} />
        <Link on={apiOn} />
        <div className="net-switch"><Split size={14} /> Backend Selection</div>
        <Fork name="API" icon={Server} role={api} health={routing?.backendHealth} enabled={apiOn} />
        <Node icon={Database} label="Shared MongoDB" on={dbOn} down={current && !routing.mongo?.connected}
          note={!current ? 'Unknown' : routing.mongo?.connected ? 'Connected' : 'Unavailable'} />
        <Link on={dbOn} />
        <div className="net-switch"><Split size={14} /> Docker Relay Selection</div>
        <Fork name="Docker" icon={Box} role={relay} health={routing?.dockerHealth} enabled={relayOn} />
        <Node icon={Globe} label="IIM Trichy OLT" note={lastNote} on={relayOn} />
      </div>
      <div className="net-key">Glow shows the selected route. OLT results reflect actual fetches on this API.
        {' '}Use Probe Now to check standby services.
      </div>
    </section>
  );
}
