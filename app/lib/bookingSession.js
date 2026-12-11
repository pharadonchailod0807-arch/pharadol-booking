const sessionPath = "/api/auth/session";
const sessionChanged = "booking_session_changed";
const checkInterval = 30_000;
const renewalWindow = 5 * 60_000;

export async function getBookingSession(signal) {
  const response = await fetch(sessionPath, { cache: "no-store", signal });
  if (response.status === 401) return null;
  if (!response.ok) throw new Error("AUTH_SESSION_CHECK_FAILED");
  const session = await response.json();
  if (!session?.success || !session.user || !Number.isFinite(session.expiresAt)) {
    throw new Error("AUTH_SESSION_INVALID_RESPONSE");
  }
  return session;
}

export function watchBookingSession(initial, onSession, signal) {
  let expiresAt = initial.expiresAt;
  let lastActivity = Date.now();
  let checking = false;

  const check = async () => {
    if (checking || signal.aborted || document.hidden) return;
    checking = true;
    try {
      const now = Date.now();
      if (now - lastActivity <= 2 * checkInterval && expiresAt > now && expiresAt - now <= renewalWindow) {
        const response = await fetch(sessionPath, { method: "POST", cache: "no-store", signal });
        if (response.status === 401) {
          if (!signal.aborted) onSession(null);
          return;
        }
      }

      const session = await getBookingSession(signal);
      if (session) expiresAt = session.expiresAt;
      if (!signal.aborted) onSession(session);
    } catch {
      // Retry temporary network failures on the next check.
    } finally {
      checking = false;
    }
  };

  const onActivity = () => {
    const wasIdle = Date.now() - lastActivity > checkInterval;
    lastActivity = Date.now();
    if (wasIdle && expiresAt - lastActivity <= renewalWindow) void check();
  };
  const onStorage = (event) => { if (event.key === sessionChanged) void check(); };
  const timer = window.setInterval(check, checkInterval);
  const activityEvents = ["pointerdown", "keydown", "touchstart"];
  activityEvents.forEach((event) => window.addEventListener(event, onActivity, { passive: true }));
  window.addEventListener("focus", check);
  window.addEventListener("storage", onStorage);
  document.addEventListener("visibilitychange", check);
  return () => {
    window.clearInterval(timer);
    activityEvents.forEach((event) => window.removeEventListener(event, onActivity));
    window.removeEventListener("focus", check);
    window.removeEventListener("storage", onStorage);
    document.removeEventListener("visibilitychange", check);
  };
}

export async function logoutBookingSession() {
  const response = await fetch("/api/auth/logout", { method: "POST", cache: "no-store" });
  if (!response.ok) throw new Error("AUTH_LOGOUT_FAILED");
  try {
    localStorage.setItem(sessionChanged, String(Date.now()));
  } catch {
    // Tabs can still detect logout on their next server check.
  }
}
