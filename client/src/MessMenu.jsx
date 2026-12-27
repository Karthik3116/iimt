import { useEffect, useState } from 'react';
import axios from 'axios';
import { Coffee, ExternalLink, Moon, RefreshCw, Sun, Sunrise } from 'lucide-react';
import { API_BASE_URL } from './config';
import './messMenu.css';

const sheet = 'https://docs.google.com/spreadsheets/d/1wqSZaxIO1eIitBvrwXwQSyALZ2AimF2Ew1lr1onXVac/edit#gid=196188593';
const icons = { breakfast: Sunrise, lunch: Sun, snacks: Coffee, dinner: Moon };
const formatDay = (date, options) => new Date(date).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', ...options });

export default function MessMenu() {
  const [menu, setMenu] = useState(null);
  const [chosen, setChosen] = useState('');
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Kolkata' });

  useEffect(() => {
    const controller = new AbortController();
    axios.get(`${API_BASE_URL}/api/mess-menu`, {
      headers: { Authorization: 'Bearer ' + localStorage.getItem('iimt_token') },
      signal: controller.signal, timeout: 30000
    }).then(({ data }) => {
      if (!data?.days?.length) throw new Error('Missing menu');
      if (!controller.signal.aborted) {
        setMenu(data);
        setFailed(false);
      }
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [attempt]);

  const days = menu?.days || [];
  const current = days.find(day => day.date === today);
  const selected = days.find(day => day.date === chosen) || current || days[0];
  return (
    <section className="mess" aria-label="Mess Menu">
      <header>
        <div>
          <h1>Mess Menu</h1>
          {selected && <p>{selected === current && 'Today · '}{formatDay(selected.date, {
            weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'
          })}</p>}
        </div>
        <button type="button" disabled={loading} aria-label="Refresh menu" onClick={() => {
          setLoading(true);
          setAttempt(n => n + 1);
        }}><RefreshCw size={18} /></button>
      </header>
      {loading && <p role="status">Checking the menu…</p>}
      {!loading && (failed || menu?.stale) && <p role="alert">
        {menu ? 'Refresh failed. Showing the last saved menu.' : 'Menu unavailable. Retry or open the college sheet below.'}
      </p>}
      {selected && <>
        {!current && <p role="status">The sheet has no menu for today. Showing the available week.</p>}
        <div className="mess-days" role="group" aria-label="Menu dates">
          {days.map(day => (
            <button key={day.date} type="button" aria-pressed={day === selected}
              aria-label={formatDay(day.date, {dateStyle: 'full'})} onClick={() => setChosen(day.date)}>
              {formatDay(day.date, { weekday: 'short' })}
              <strong>{day.date.slice(-2)}</strong>
            </button>
          ))}
        </div>
        <div className="mess-meals">
          {selected.meals.map(meal => {
            const Icon = icons[meal.name.toLowerCase()] || Coffee;
            return <article key={meal.name}>
              <h2><Icon size={19} />{meal.name}<span>{meal.time}</span></h2>
              <dl>
                {meal.items.map(({ label, dish }, i) => (
                  <div key={i}><dt>{label}</dt><dd>{dish}</dd></div>
                ))}
              </dl>
              {!meal.items.length && <p>Menu pending</p>}
            </article>;
          })}
        </div>
      </>}
      <footer>
        <a href={sheet} target="_blank" rel="noopener noreferrer">Open college sheet <ExternalLink size={14} /></a>
        {menu && <span>Synced {new Date(menu.updatedAt).toLocaleString('en-IN', {
          day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata'
        })} IST</span>}
      </footer>
    </section>
  );
}
