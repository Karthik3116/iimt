function platform(nav) {
  const ua = nav.userAgent;
  const ios = /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && nav.maxTouchPoints > 1);
  const android = /Android/i.test(ua);
  const embedded = /Instagram|FBAN|FBAV|WhatsApp|Line\/|; wv\)/i.test(ua) ||
    (ios && /AppleWebKit/i.test(ua) && !/Safari|CriOS|FxiOS|EdgiOS/i.test(ua));
  return { ios, android, embedded };
}

// Own the single-use prompt for the lifetime of the student portal, including
// before sign-in. No persistent flag that could survive an uninstall.
export function watchPortalInstall(win, publish, showHelp) {
  const { navigator: nav, document, location } = win;
  const { ios, android, embedded } = platform(nav);
  const display = win.matchMedia('(display-mode: standalone)');
  const running = () => display.matches || nav.standalone === true;
  const manual = embedded ? (ios ? 'ios-browser' : 'android-browser') : ios ? 'ios' : android ? 'android' : null;
  let webInstall = !embedded && typeof nav.install === 'function' && win.isSecureContext;
  let prompt = null;
  let installed = false;
  let listed = false;
  let busy = false;
  let disposed = false;
  let revision = 0;

  function render() {
    if (disposed) return;
    const canOpen = webInstall || (android && !embedded && location.protocol === 'https:');
    const visible = !running() && (installed ? canOpen : webInstall || prompt || manual);
    publish(visible ? { installed, busy, activate } : null);
  }

  function confirmInstall() {
    if (disposed) return;
    revision++;
    installed = true;
    prompt = null;
    showHelp(null);
    render();
  }

  function beforeInstall(event) {
    if (running() || embedded) return;
    event.preventDefault();
    revision++;
    installed = false;
    prompt = event;
    render();
  }

  async function refresh() {
    const current = ++revision;
    if (running()) showHelp(null);
    render();
    if (running() || document.hidden || busy || embedded ||
        typeof nav.getInstalledRelatedApps !== 'function') return;
    try {
      const apps = await nav.getInstalledRelatedApps();
      if (current !== revision || disposed) return;
      const matches = apps.some(app => app.platform === 'webapp' &&
        (app.url === location.origin + '/manifest.json' || app.url === '/manifest.json' ||
         app.id === location.origin + '/'));
      // An accepted WebAPK can take time to appear. Only infer removal
      // when the same browser has previously listed this installation.
      if (matches) confirmInstall();
      else if (listed) {
        installed = false;
        render();
      }
      listed = matches;
    } catch {
      // Private browsing and some browser policies withhold this information.
    }
  }

  async function activate() {
    if (disposed || busy || running()) return;
    busy = true;
    revision++;
    render();
    try {
      // Browser prompts and Android intents must run during the original tap.
      if (webInstall) {
        await nav.install();
        confirmInstall();
      } else if (installed && android) {
        // Ask Android to resolve the verified portal URL. Never pass URL
        // parameters, credentials or a guessed WebAPK package to other apps.
        const fallback = encodeURIComponent(location.origin + '/');
        location.assign('intent://' + location.host + '/#Intent;scheme=https;' +
          'action=android.intent.action.VIEW;S.browser_fallback_url=' + fallback + ';end');
      } else if (prompt) {
        const event = prompt;
        prompt = null;
        await event.prompt();
        const choice = await event.userChoice;
        if (choice.outcome === 'accepted') confirmInstall();
      } else {
        showHelp(manual);
      }
    } catch (error) {
      if (disposed || error.name === 'AbortError') return;
      // If the newer API is blocked, keep any captured prompt for the next tap.
      webInstall = false;
      showHelp(installed ? 'open' : manual || 'browser');
    } finally {
      busy = false;
      render();
    }
  }

  win.addEventListener('beforeinstallprompt', beforeInstall);
  win.addEventListener('appinstalled', confirmInstall);
  win.addEventListener('pageshow', refresh);
  document.addEventListener('visibilitychange', refresh);
  display.addEventListener?.('change', refresh);
  refresh();
  return () => {
    disposed = true;
    win.removeEventListener('beforeinstallprompt', beforeInstall);
    win.removeEventListener('appinstalled', confirmInstall);
    win.removeEventListener('pageshow', refresh);
    document.removeEventListener('visibilitychange', refresh);
    display.removeEventListener?.('change', refresh);
  };
}
