import { api } from "./api.js";
import { setState, state } from "./state.js";
import { platform } from "./platform.js";

// Marks the open chat's session read on the daemon when a person is looking:
// on open, after a turn ends in it, and when the window comes back into
// focus. The tab must be visible, the window focused, and input seen within
// readIdleSeconds (0 disables the check); an abandoned window leaves the
// session unread for an active client to mark. Debounced so a replay's run
// of turn_completes sends one request. Whether the person is looking is
// decided when the mark is requested, not when the debounce fires, so
// swiping out of the chat right after a turn ends still marks it.
const DEBOUNCE_MS = 300;
let lastInputAt = Date.now();
let timer: ReturnType<typeof setTimeout> | undefined;
let pendingId: string | undefined;

export function markOpenChatRead(): void {
  const sessionId = seenSessionId();
  if (sessionId === undefined) {
    return;
  }
  if (timer !== undefined) {
    clearTimeout(timer);
    if (pendingId !== undefined && pendingId !== sessionId) {
      sendRead(pendingId);
    }
  }
  pendingId = sessionId;
  timer = setTimeout(() => {
    timer = undefined;
    pendingId = undefined;
    sendRead(sessionId);
  }, DEBOUNCE_MS);
}

// Without an idle limit a lease still has to lapse, so an abandoned tab stops counting.
const UNLIMITED_IDLE_LEASE_MS = 120_000;
let reportPresence: (() => void) | undefined;
let presenceSentUntil = 0;
let presenceSentSpan = 0;

// Installed by the bridge, which owns the socket the lease travels on.
export function setPresenceReporter(fn: () => void): void {
  reportPresence = fn;
}

// How long from now a person stays behind this tab, or null when away (not
// the open chat, hidden, unfocused or idle). The daemon expires it on its
// own, so going idle needs no message.
export function presenceLeaseMs(now = Date.now()): number | null {
  if (state.view !== "chat" || platform.pageVisibility() !== "visible" || !platform.pageHasFocus()) {
    return null;
  }
  const idleMs = state.readIdleSeconds * 1000;
  if (idleMs <= 0) {
    return UNLIMITED_IDLE_LEASE_MS;
  }
  const left = lastInputAt + idleMs - now;
  return left > 0 ? left : null;
}

export function notePresenceSent(span: number | null, now = Date.now()): void {
  presenceSentSpan = span ?? 0;
  presenceSentUntil = span === null ? 0 : now + span;
}

// Input keeps the lease alive; resend only once half of it is used up.
function refreshPresence(now: number): void {
  if (presenceSentUntil - now > presenceSentSpan / 2) {
    return;
  }
  reportPresence?.();
}

function isIdle(now = Date.now()): boolean {
  const idleMs = state.readIdleSeconds * 1000;
  return idleMs > 0 && now - lastInputAt > idleMs;
}

// Input after an idle stretch marks the open chat read; the first sight of
// a session that finished while nobody was looking.
function noteInput(): void {
  const now = Date.now();
  const wasIdle = isIdle(now);
  if (!wasIdle && now - lastInputAt < 1000) {
    return;
  }
  lastInputAt = now;
  if (wasIdle) {
    markOpenChatRead();
  }
  refreshPresence(now);
}

export function initReadTracking(): void {
  platform.onUserInput(noteInput);
  platform.onWindowFocus(() => {
    lastInputAt = Date.now();
    markOpenChatRead();
    reportPresence?.();
  });
  platform.onWindowBlur(() => reportPresence?.());
  platform.onVisibilityChange(() => {
    if (platform.pageVisibility() === "visible" && platform.pageHasFocus()) {
      lastInputAt = Date.now();
    }
    reportPresence?.();
  });
}

// Mobile read-marking failures only reproduce on a real phone, so each
// decision is recorded in the extension log via /api/client-log.
function logRead(line: string): void {
  void fetch("/api/client-log", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ line: `read: ${line}` }),
    keepalive: true,
  }).catch(() => undefined);
}

function seenSessionId(): string | undefined {
  const sessionId = state.current?.sessionId;
  if (state.view !== "chat") {
    return undefined;
  }
  const why: string[] = [];
  if (platform.pageVisibility() !== "visible") {
    why.push(`vis=${platform.pageVisibility()}`);
  }
  if (!platform.pageHasFocus()) {
    why.push("nofocus");
  }
  if (isIdle()) {
    why.push(`idle=${Math.round((Date.now() - lastInputAt) / 1000)}s`);
  }
  if (why.length > 0) {
    logRead(`skip ${sessionId ?? "-"} ${why.join(" ")}`);
    return undefined;
  }
  return sessionId;
}

function sendRead(sessionId: string): void {
  const row = state.sessions.find((s) => s.sessionId === sessionId);
  if (row?.unread) {
    setState({ sessions: state.sessions.map((s) => (s === row ? { ...s, unread: false } : s)) });
  }
  void api(`/api/sessions/${encodeURIComponent(sessionId)}/read`, {
    method: "PATCH",
    body: JSON.stringify({ read: true }),
  })
    .then(() => logRead(`sent ${sessionId}`))
    .catch((err: unknown) => logRead(`failed ${sessionId} ${String(err)}`));
}
