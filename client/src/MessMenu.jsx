import { useEffect, useMemo, useRef, useState } from 'react';
import axios from 'axios';
import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  Coffee,
  ExternalLink,
  LayoutGrid,
  Moon,
  RefreshCw,
  Search,
  Sun,
  Sunrise,
  X
} from 'lucide-react';
import { API_BASE_URL } from './config';
import './messMenu.css';

const sheet =
  'https://docs.google.com/spreadsheets/d/1wqSZaxIO1eIitBvrwXwQSyALZ2AimF2Ew1lr1onXVac/edit#gid=196188593';

const icons = { breakfast: Sunrise, lunch: Sun, snacks: Coffee, dinner: Moon };

const isCommonItem = label => /common\s*items?/i.test(label || '');

const formatDay = (date, options) =>
  new Date(date).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', ...options });

const campusDate = () =>
  new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Kolkata' });

const getActiveMealKey = () => {
  const parts = new Date()
    .toLocaleTimeString('en-GB', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    })
    .split(':')
    .map(Number);
  const mins = parts[0] * 60 + parts[1];
  if (mins < 10 * 60 + 30) return 'breakfast';
  if (mins < 15 * 60) return 'lunch';
  if (mins < 18 * 60 + 30) return 'snacks';
  return 'dinner';
};

export default function MessMenu() {
  const [menu, setMenu] = useState(null);
  const [chosen, setChosen] = useState('');
  const [activeMeal, setActiveMeal] = useState(() => getActiveMealKey());
  const [query, setQuery] = useState('');
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [today, setToday] = useState(campusDate);

  const stripRef = useRef(null);
  const selectedButton = useRef(null);

  useEffect(() => {
    const checkDate = () => {
      const now = campusDate();
      if (now !== today) {
        setToday(now);
        setChosen('');
        setActiveMeal(getActiveMealKey());
        setAttempt(n => n + 1);
      }
    };
    const timer = setInterval(checkDate, 60000);
    document.addEventListener('visibilitychange', checkDate);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', checkDate);
    };
  }, [today]);

  useEffect(() => {
    const controller = new AbortController();
    axios
      .get(`${API_BASE_URL}/api/mess-menu`, {
        headers: { Authorization: 'Bearer ' + localStorage.getItem('iimt_token') },
        signal: controller.signal,
        timeout: 30000
      })
      .then(({ data }) => {
        if (!Array.isArray(data?.days)) throw new Error('Missing menu');
        if (!controller.signal.aborted) {
          setMenu(data);
          setFailed(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [attempt]);

  const days = menu?.days || [];
  const current = days.find(day => day.date === today);
  const selected = days.find(day => day.date === chosen) || current;
  const isTodaySelected = Boolean(current && selected === current);
  const currentMealKey = getActiveMealKey();

  useEffect(() => {
    const button = selectedButton.current;
    const strip = stripRef.current;
    if (!button || !strip) return;
    strip.scrollTo({
      left: button.offsetLeft - (strip.clientWidth - button.offsetWidth) / 2,
      behavior: 'smooth'
    });
  }, [selected]);

  const scrollStrip = dir => {
    if (!stripRef.current) return;
    stripRef.current.scrollBy({ left: dir * 240, behavior: 'smooth' });
  };

  const visibleMeals = useMemo(() => {
    if (!selected?.meals) return [];
    const q = query.trim().toLowerCase();

    if (q) {
      return selected.meals
        .map(meal => ({
          ...meal,
          items: meal.items.filter(
            ({ label, dish }) =>
              label?.toLowerCase().includes(q) || dish?.toLowerCase().includes(q)
          )
        }))
        .filter(meal => meal.items.length > 0);
    }

    if (activeMeal === 'all') return selected.meals;

    const match = selected.meals.find(m => m.name.toLowerCase() === activeMeal);
    return match ? [match] : selected.meals;
  }, [selected, activeMeal, query]);

  const isSingleView = !query.trim() && activeMeal !== 'all' && visibleMeals.length === 1;

  return (
    <section className="mess" aria-label="Mess Menu">
      {/* Header */}
      <header className="mess-header">
        <div className="mess-title">
          <h1>Mess Menu</h1>
          {selected && (
            <p className="mess-subtitle">
              {isTodaySelected && <span className="mess-today-badge">Today</span>}
              <span>
                {formatDay(selected.date, {
                  weekday: 'long',
                  day: 'numeric',
                  month: 'long',
                  year: 'numeric'
                })}
              </span>
            </p>
          )}
        </div>

        <div className="mess-actions">
          {current && (
            <button
              type="button"
              className="mess-today-btn"
              disabled={isTodaySelected}
              onClick={() => {
                setChosen(current.date);
                setActiveMeal(getActiveMealKey());
              }}
              aria-label="Jump to today's menu"
            >
              <Calendar size={15} />
              <span>Today</span>
            </button>
          )}
          <button
            type="button"
            className="mess-icon-btn"
            disabled={loading}
            aria-label="Refresh menu"
            onClick={() => {
              setLoading(true);
              setAttempt(n => n + 1);
            }}
          >
            <RefreshCw size={17} className={loading ? 'mess-spin' : ''} />
          </button>
        </div>
      </header>

      {/* Banners */}
      {loading && (
        <p className="mess-banner" role="status">
          Checking the menu…
        </p>
      )}

      {!loading && (failed || menu?.stale) && (
        <p className="mess-banner mess-banner-alert" role="alert">
          {menu
            ? 'Refresh failed. Showing the last saved menu.'
            : 'Menu unavailable. Retry or open the college sheet below.'}
        </p>
      )}

      {menu && !days.length && (
        <p className="mess-banner" role="status">
          No menus have been published yet.
        </p>
      )}

      {days.length > 0 && (
        <>
          {!selected && (
            <p className="mess-banner" role="status">
              Today’s menu hasn’t been posted. Select a date below to view its menu.
            </p>
          )}

          {/* Date Strip with Prev/Next arrows */}
          <div className="mess-days-shell">
            <button
              type="button"
              className="mess-strip-nav"
              aria-label="Scroll dates left"
              onClick={() => scrollStrip(-1)}
            >
              <ChevronLeft size={16} />
            </button>

            <div className="mess-days" ref={stripRef} role="group" aria-label="Menu dates">
              {days.map(day => {
                const isToday = day === current;
                return (
                  <button
                    key={day.date}
                    ref={day === selected ? selectedButton : null}
                    type="button"
                    className="mess-day-btn"
                    data-today={isToday || undefined}
                    aria-pressed={day === selected}
                    aria-label={formatDay(day.date, { dateStyle: 'full' })}
                    onClick={() => setChosen(day.date)}
                  >
                    <span className="mess-day-week">
                      {formatDay(day.date, { weekday: 'short' })}
                    </span>
                    <strong className="mess-day-num">{day.date.slice(-2)}</strong>
                    <span className="mess-day-month">
                      {formatDay(day.date, { month: 'short' })}
                    </span>
                    {isToday && <span className="mess-today-dot" aria-hidden="true" />}
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              className="mess-strip-nav"
              aria-label="Scroll dates right"
              onClick={() => scrollStrip(1)}
            >
              <ChevronRight size={16} />
            </button>
          </div>

          {/* Meal Tabs + Search Bar */}
          {selected && (
            <>
              <div className="mess-toolbar">
                <div className="mess-tabs" role="tablist" aria-label="Filter by meal">
                  {selected.meals.map(meal => {
                    const key = meal.name.toLowerCase();
                    const Icon = icons[key] || Coffee;
                    const isActive = !query.trim() && activeMeal === key;
                    const isNow = isTodaySelected && key === currentMealKey;
                    return (
                      <button
                        key={meal.name}
                        type="button"
                        role="tab"
                        aria-selected={isActive}
                        className="mess-tab"
                        data-meal={key}
                        onClick={() => {
                          setQuery('');
                          setActiveMeal(key);
                        }}
                      >
                        <Icon size={15} />
                        <span>{meal.name}</span>
                        {isNow && <span className="mess-now-pill">Now</span>}
                      </button>
                    );
                  })}

                  <button
                    type="button"
                    role="tab"
                    aria-selected={!query.trim() && activeMeal === 'all'}
                    className="mess-tab"
                    onClick={() => {
                      setQuery('');
                      setActiveMeal('all');
                    }}
                  >
                    <LayoutGrid size={15} />
                    <span>All</span>
                  </button>
                </div>

                <label className="mess-search">
                  <Search size={15} className="mess-search-icon" aria-hidden="true" />
                  <input
                    type="search"
                    value={query}
                    onChange={e => setQuery(e.target.value)}
                    placeholder="Find a dish (e.g. paneer, egg)…"
                    aria-label="Search dishes in today's menu"
                  />
                  {query && (
                    <button
                      type="button"
                      className="mess-search-clear"
                      aria-label="Clear search"
                      onClick={() => setQuery('')}
                    >
                      <X size={14} />
                    </button>
                  )}
                </label>
              </div>

              {/* Meals Area */}
              {visibleMeals.length ? (
                <div className={`mess-meals ${isSingleView ? 'mess-meals-single' : ''}`}>
                  {visibleMeals.map(meal => {
                    const key = meal.name.toLowerCase();
                    const Icon = icons[key] || Coffee;
                    const isNow = isTodaySelected && key === currentMealKey;
                    const regularItems = meal.items.filter(item => !isCommonItem(item.label));
                    const commonItems = meal.items.filter(item => isCommonItem(item.label));

                    return (
                      <article className="mess-card" data-meal={key} key={meal.name}>
                        <div className="mess-card-head">
                          <span className="mess-meal-icon" aria-hidden="true">
                            <Icon size={18} />
                          </span>
                          <div className="mess-card-title">
                            <h2>{meal.name}</h2>
                            {isNow && <span className="mess-live-tag">Serving / Up Next</span>}
                          </div>
                          {meal.time && <span className="mess-time">{meal.time}</span>}
                        </div>

                        {meal.items.length ? (
                          <div className="mess-card-body">
                            {regularItems.length > 0 && (
                              <div className="mess-grid">
                                {regularItems.map(({ label, dish }, i) => (
                                  <div className="mess-item" key={i}>
                                    <span className="mess-item-label">{label}</span>
                                    <span className="mess-item-dish">{dish || '—'}</span>
                                  </div>
                                ))}
                              </div>
                            )}

                            {commonItems.length > 0 && (
                              <div className="mess-common-section">
                                {commonItems.map(({ label, dish }, i) => (
                                  <div className="mess-common-group" key={i}>
                                    <span className="mess-common-label">{label}</span>
                                    <div className="mess-common-bar">{dish || '—'}</div>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        ) : (
                          <p className="mess-empty">Menu pending</p>
                        )}
                      </article>
                    );
                  })}
                </div>
              ) : (
                <div className="mess-no-match">
                  <p>No dishes matching “{query}” on this day.</p>
                  <button type="button" onClick={() => setQuery('')}>
                    Clear search
                  </button>
                </div>
              )}
            </>
          )}
        </>
      )}

      {/* Footer */}
      <footer className="mess-footer">
        <a href={sheet} target="_blank" rel="noopener noreferrer">
          Open college sheet <ExternalLink size={14} />
        </a>
        {menu && (
          <span>
            Synced{' '}
            {new Date(menu.updatedAt).toLocaleString('en-IN', {
              day: 'numeric',
              month: 'short',
              hour: 'numeric',
              minute: '2-digit',
              timeZone: 'Asia/Kolkata'
            })}{' '}
            IST
          </span>
        )}
      </footer>
    </section>
  );
}