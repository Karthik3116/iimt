// One in-memory cache per signed-in portal. Leaving the menu only unsubscribes
// its UI, so a pending request survives tab switches. Never persist sheet data.
const maxAge = 10 * 60 * 1000;
const retryDelay = 60 * 1000;

export function createMenuSource(load) {
  const listeners = new Set();
  let state = { menu: null, loading: true, failed: false };
  let nextCheck = 0;
  let pending;

  function publish(next) {
    state = next;
    listeners.forEach(notify => notify());
  }

  async function refresh(force = false) {
    if (pending || (!force && Date.now() < nextCheck)) return;
    const controller = new AbortController();
    pending = controller;
    publish({ ...state, loading: true });
    try {
      const menu = await load(controller.signal);
      if (controller.signal.aborted) return;
      if (!Array.isArray(menu?.days)) throw new Error('Missing menu');
      const now = Date.now();
      const expires = (Number(menu.updatedAt) || now) + maxAge;
      nextCheck = menu.stale ? now + retryDelay : Math.min(now + maxAge, expires);
      publish({ menu, loading: false, failed: false });
    } catch (error) {
      if (controller.signal.aborted) return;
      const denied = [401, 403].includes(error.response?.status);
      nextCheck = Date.now() + retryDelay;
      publish({ menu: denied ? null : state.menu, loading: false, failed: true });
    } finally {
      if (pending === controller) pending = undefined;
    }
  }

  return {
    snapshot: () => state,
    subscribe(notify) {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    refresh,
    cancel() {
      pending?.abort();
      pending = undefined;
    }
  };
}
