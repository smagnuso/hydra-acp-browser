import { test } from "node:test";
import assert from "node:assert/strict";

const listeners = new Map<string, () => void>();
const doc = {
  visibilityState: "visible",
  focused: true,
  hasFocus() {
    return doc.focused;
  },
  addEventListener(type: string, fn: () => void) {
    listeners.set(type, fn);
  },
  removeEventListener() {},
};
(globalThis as { document?: unknown }).document = doc;
(globalThis as { window?: unknown }).window = { addEventListener() {} };
(globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame ??= () => 0;
globalThis.fetch = (async () => new Response(null, { status: 204 })) as typeof fetch;

const { state } = await import("../src/core/state.js");
const { initReadTracking, presenceLeaseMs, setPresenceReporter, notePresenceSent } = await import(
  "../src/core/read-state.js"
);
initReadTracking();
import type { ChatState } from "../src/core/types.js";

function openChat(sessionId: string): void {
  state.view = "chat";
  state.current = { sessionId } as ChatState;
}

test("presence lease is the time left of the idle window while the chat is in view", () => {
  openChat("p1");
  state.readIdleSeconds = 180;
  listeners.get("keydown")?.();
  const lease = presenceLeaseMs();
  assert.ok(lease !== null && lease > 0 && lease <= 180_000);
});

test("presence lease is null when hidden, unfocused, off the chat or idle", () => {
  openChat("p2");
  const realNow = Date.now;
  Date.now = () => realNow() + 10 * 60_000;
  try {
    assert.equal(presenceLeaseMs(), null);
  } finally {
    Date.now = realNow;
  }
  doc.focused = false;
  assert.equal(presenceLeaseMs(), null);
  doc.focused = true;
  doc.visibilityState = "hidden";
  assert.equal(presenceLeaseMs(), null);
  doc.visibilityState = "visible";
  state.view = "list";
  assert.equal(presenceLeaseMs(), null);
});

test("input resends the lease only once half of it is used up", () => {
  openChat("p3");
  state.readIdleSeconds = 180;
  let sent = 0;
  setPresenceReporter(() => {
    sent++;
  });
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    notePresenceSent(180_000, now);
    now += 5_000;
    listeners.get("keydown")?.();
    assert.equal(sent, 0);
    now += 100_000;
    listeners.get("keydown")?.();
    assert.equal(sent, 1);
  } finally {
    Date.now = realNow;
  }
});
