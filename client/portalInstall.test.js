import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { watchPortalInstall } from './src/portalInstall.js';

const origin = 'https://portal.example';
const installed = [{ platform: 'webapp', url: origin + '/manifest.json' }];

function browser(nav = {}, standalone = false) {
  const display = Object.assign(new EventTarget(), { matches: standalone });
  const launches = [];
  const win = Object.assign(new EventTarget(), {
    navigator: { userAgent: 'Android', ...nav },
    document: new EventTarget(),
    isSecureContext: true,
    matchMedia: () => display,
    location: { origin, host: 'portal.example', protocol: 'https:', assign: url => launches.push(url) }
  });
  const state = { win, display, launches };
  state.dispose = watchPortalInstall(win, action => { state.action = action; }, mode => { state.help = mode; });
  return state;
}

function offer(win, outcome) {
  let calls = 0;
  const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
    prompt: async () => { calls++; },
    userChoice: Promise.resolve({ outcome })
  });
  win.dispatchEvent(event);
  assert.equal(event.defaultPrevented, true);
  return () => calls;
}

test('the existing root app identity covers portal links and declares its own manifest', () => {
  const manifest = JSON.parse(readFileSync(new URL('./public/manifest.json', import.meta.url)));
  assert.equal(manifest.id, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.display, 'standalone');
  assert.ok(manifest.related_applications.some(a => a.platform === 'webapp' && a.url === '/manifest.json'));
});

test('Android consumes each prompt once, even on double taps and dismissal', async () => {
  const b = browser();
  const count = offer(b.win, 'dismissed');
  await Promise.all([b.action.activate(), b.action.activate()]);
  await b.action.activate();
  assert.equal(count(), 1);
  assert.equal(b.help, 'android');
  offer(b.win, 'accepted');
  await b.action.activate();
  assert.equal(b.action.installed, true);
  assert.equal(b.help, null);
});

test('Android uses only a matching installed web app and requires a tap for an intent', async () => {
  let apps = [{ platform: 'play', id: 'something' }, { platform: 'webapp', url: 'https://other.example/manifest.json' }];
  const b = browser({ getInstalledRelatedApps: async () => apps });
  await Promise.resolve();
  assert.equal(b.action.installed, false);
  apps = installed;
  b.win.document.dispatchEvent(new Event('visibilitychange'));
  await Promise.resolve();
  assert.equal(b.action.installed, true);
  assert.equal(b.launches.length, 0);
  await b.action.activate();
  assert.match(b.launches[0], /^intent:\/\/portal\.example\/#Intent;scheme=https;/);
  assert.ok(b.launches[0].includes('S.browser_fallback_url=' + encodeURIComponent(origin + '/')));
  apps = [];
  b.win.dispatchEvent(new Event('pageshow'));
  await Promise.resolve();
  assert.equal(b.action.installed, false);
});

test('modern browser install/open supports cancellation and retry', async () => {
  let calls = 0;
  const b = browser({ install: async () => {
    if (!calls++) throw new DOMException('Canceled', 'AbortError');
  } });
  await b.action.activate();
  assert.equal(b.action.installed, false);
  assert.equal(b.action.busy, false);
  await b.action.activate();
  assert.equal(b.action.installed, true);
  await b.action.activate();
  assert.equal(calls, 3);
  assert.equal(b.launches.length, 0);
});

test('iOS, desktop-mode iPad and embedded browsers get the appropriate instructions', async () => {
  for (const [userAgent, mode] of [
    ['iPhone AppleWebKit Safari', 'ios'], ['iPhone AppleWebKit CriOS', 'ios'],
    ['Macintosh AppleWebKit Safari', 'ios'], ['iPhone Instagram', 'ios-browser'],
    ['Android; wv)', 'android-browser']
  ]) {
    const b = browser({ userAgent, maxTouchPoints: 5 });
    await b.action.activate();
    assert.equal(b.help, mode);
  }
});

test('installed window, iOS standalone and display mode changes suppress the controls', async () => {
  assert.equal(browser({ standalone: true, userAgent: 'iPhone' }).action, null);
  assert.equal(browser({}, true).action, null);
  const b = browser();
  await b.action.activate();
  b.display.matches = true;
  b.display.dispatchEvent(new Event('change'));
  assert.equal(b.help, null);
  assert.equal(b.action, null);
});

test('blocked detection, late replies and disposed listeners cannot override a newer prompt', async () => {
  const b = browser({ getInstalledRelatedApps: async () => installed });
  offer(b.win, 'dismissed');
  await Promise.resolve();
  assert.equal(b.action.installed, false);
  b.dispose();
  b.win.dispatchEvent(new Event('appinstalled'));
  assert.equal(b.action.installed, false);
  const other = browser({ getInstalledRelatedApps: async () => { throw new Error('unavailable'); } });
  await Promise.resolve();
  assert.equal(other.action.installed, false);
  other.win.dispatchEvent(new Event('appinstalled'));
  assert.equal(other.action.installed, true);
});
