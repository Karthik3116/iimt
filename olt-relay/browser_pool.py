"""One warm Chromium process. Only unused anonymous contexts may be handed out."""
from collections import deque
from contextlib import contextmanager
from pathlib import Path
import threading
import time

LOGIN_FORM = "return !!(document.querySelector('#UserName') && document.querySelector('#Password'));"


class BrowserBusy(Exception):
    pass


def memory_pressure():
    """Container working set as a fraction of its limit (cgroups v2 or v1)."""
    for folder, usage, limit, reclaimable in (
        ("/sys/fs/cgroup", "memory.current", "memory.max", "inactive_file"),
        ("/sys/fs/cgroup/memory", "memory.usage_in_bytes", "memory.limit_in_bytes", "total_inactive_file"),
    ):
        try:
            base = Path(folder)
            maximum = int((base / limit).read_text())
            used = int((base / usage).read_text())
            stats = dict(line.split() for line in (base / "memory.stat").read_text().splitlines())
            if maximum > 0:
                return max(0, used - int(stats.get(reclaimable, 0))) / maximum
        except (OSError, ValueError):
            continue
    return None


class BrowserPool:
    HEARTBEAT = 30
    FORM_TTL = 900
    MAX_USES = 50
    MAX_AGE = 6 * 3600
    MAX_WAITERS = 8

    def __init__(self, launch, configure, preload, log, concurrency=2):
        self.launch = launch
        self.configure = configure
        self.preload = preload
        self.log = log
        self.limit = min(4, max(1, concurrency))
        self.condition = threading.Condition()
        self.control = threading.Lock()
        self.queue = deque()
        self.active = set()
        self.root = self.spare = None
        self.uses = 0
        self.born = self.retry_at = self.checked = 0
        self.preparing = self.draining = self.stopping = False
        self.worker = None

    def start(self):
        self.stopping = False
        self.worker = threading.Thread(target=self._maintain, name="chromium-supervisor", daemon=True)
        self.worker.start()

    def stop(self):
        with self.condition:
            self.stopping = True
            self.condition.notify_all()
        self.worker.join(timeout=45)

    def _capacity(self):
        return 1 if (memory_pressure() or 0) >= 0.70 else self.limit

    def status(self):
        with self.condition:
            return {
                "ready": self.root is not None and not self.draining and not self.stopping,
                "loginPreloaded": self.spare is not None,
                "active": len(self.active), "queued": len(self.queue),
                "capacity": self._capacity(), "recycling": self.draining,
            }

    def _open(self):
        # Browser-level commands must be serialized. Never fall back to the
        # default browser profile if isolated context creation fails.
        context = None
        try:
            with self.control:
                send = self.root.browser._run_cdp
                context = send("Target.createBrowserContext", disposeOnDetach=True)["browserContextId"]
                target = send("Target.createTarget", url="about:blank", browserContextId=context)["targetId"]
                tab = self.root.get_tab(target)
                info = tab.run_cdp("Target.getTargetInfo")["targetInfo"]
                if info.get("browserContextId") != context:
                    raise RuntimeError("Browser context mismatch")
            self.configure(tab)
            return context, tab
        except Exception:
            if context is not None:
                self._dispose(context)
            self._drain()
            raise

    def _dispose(self, context):
        try:
            with self.control:
                self.root.browser._run_cdp("Target.disposeBrowserContext", browserContextId=context)
        except Exception:
            # No further admissions until a failed cleanup has been resolved.
            self._drain()

    def _drain(self):
        with self.condition:
            self.draining = True
            self.condition.notify_all()

    def _reserve(self, key, timeout):
        deadline = time.monotonic() + timeout
        with self.condition:
            if (self.stopping or len(self.queue) >= self.MAX_WAITERS
                    or key in self.active or key in self.queue):
                raise BrowserBusy
            self.queue.append(key)
            try:
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or self.stopping:
                        raise BrowserBusy
                    if (self.queue[0] == key and self.root is not None and not self.draining
                            and len(self.active) + int(self.preparing) < self._capacity()):
                        self.active.add(key)
                        slot, self.spare = self.spare, None
                        return slot
                    self.condition.wait(remaining)
            finally:
                self.queue.remove(key)
                self.condition.notify_all()

    @contextmanager
    def checkout(self, username, timeout=20):
        key = username.casefold()
        slot = self._reserve(key, timeout)
        context = None
        try:
            if slot:
                context, tab, created = slot
                try:
                    warm = time.monotonic() - created < self.FORM_TTL and tab.run_js(LOGIN_FORM, timeout=3)
                except Exception:
                    self._dispose(context)
                    context = None
                    slot = None
            if not slot:
                context, tab = self._open()
                warm = False
            yield tab, warm
        finally:
            if context is not None:
                self._dispose(context)
            with self.condition:
                self.active.remove(key)
                self.uses += 1
                if self.uses >= self.MAX_USES:
                    self.draining = True
                self.condition.notify_all()

    def _prepare(self):
        context = None
        try:
            context, tab = self._open()
            self.preload(tab)
            with self.condition:
                self.spare = context, tab, time.monotonic()
                context = None
            self.log("Anonymous login page ready")
        except Exception as err:
            self.log(f"Login preload unavailable ({type(err).__name__})")
            self.retry_at = time.monotonic() + 120
        finally:
            if context is not None:
                self._dispose(context)
            with self.condition:
                self.preparing = False
                self.condition.notify_all()

    def _maintain(self):
        # Only this thread replaces the root. Slow browser and portal calls
        # are outside the condition lock so health and queue waits stay bounded.
        while True:
            now = time.monotonic()
            with self.condition:
                age = now - self.born
                pressure = memory_pressure() or 0
                if self.root and (age >= self.MAX_AGE or (pressure >= 0.85 and age >= 120)):
                    self.draining = True
                if self.stopping or self.draining:
                    if self.active:
                        self.condition.wait(self.HEARTBEAT)
                        continue
                    old, self.root, self.spare = self.root, None, None
                    self.draining = False
                    action = "close"
                elif self.root is None:
                    action = "launch"
                elif self.spare and (now - self.spare[2] >= self.FORM_TTL or pressure >= 0.80):
                    context, self.spare = self.spare[0], None
                    action = "discard"
                elif now - self.checked >= self.HEARTBEAT:
                    self.checked = now
                    action = "check"
                elif (not self.spare and not self.active and not self.queue
                      and pressure < 0.70 and now >= self.retry_at):
                    self.preparing = True
                    action = "prepare"
                else:
                    self.condition.wait(self.HEARTBEAT)
                    continue

            if action == "close":
                if old:
                    try:
                        old.quit(timeout=5, force=True)
                    except Exception as err:
                        self.log(f"Chromium shutdown failed ({type(err).__name__})")
                    old = None
                if self.stopping:
                    return
                self.log("Recycling Chromium after draining requests")
            elif action == "launch":
                try:
                    root = self.launch()
                    with self.condition:
                        self.root = root
                        self.uses = 0
                        self.born = self.checked = time.monotonic()
                        self.condition.notify_all()
                    self.log("Warm Chromium ready")
                except Exception as err:
                    self.log(f"Chromium launch failed ({type(err).__name__})")
                    with self.condition:
                        self.condition.wait_for(lambda: self.stopping, timeout=10)
            elif action == "discard":
                self._dispose(context)
            elif action == "check":
                try:
                    if self.root.run_js("return 1;", timeout=3) != 1:
                        self._drain()
                except Exception:
                    self._drain()
            else:
                self._prepare()
