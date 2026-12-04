import { test } from "node:test";
import assert from "node:assert/strict";

(globalThis as { window?: unknown }).window = { addEventListener() {} };
(globalThis as { document?: unknown }).document = {
  visibilityState: "visible",
  hasFocus: () => true,
  addEventListener() {},
  removeEventListener() {},
};

const fetched: Array<{ url: string; body: Record<string, unknown> }> = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  fetched.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
  return Response.json({ path: "", entries: [], repo: true, files: [] });
}) as typeof fetch;

const { state } = await import("../src/core/state.js");
const { handleNotification } = await import("../src/core/acp.js");
const { adoptSessionCwd } = await import("../src/core/session-cwd.js");
import type { ChatState, SessionInfo } from "../src/core/types.js";

function chat(cwd: string): ChatState {
  const c = {
    sessionId: "s1",
    cwd,
    log: [],
    toolCalls: new Map(),
    fileOverlay: null,
    savedFileView: { dirPath: "src", previewPath: "src/a.ts", previewRaw: false },
    fileMentions: new Map([["src/a.ts", { relPath: "src/a.ts" }]]),
    fileMentionsVersion: 3,
    mentions: new Map([["@a.ts", { path: "src/a.ts" }]]),
    diffPane: null,
    inTurn: false,
  } as unknown as ChatState;
  state.current = c;
  state.sessions = [{ sessionId: "s1", cwd } as SessionInfo];
  fetched.length = 0;
  return c;
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

test("a first fill sets cwd and keeps nothing else from changing", () => {
  const c = chat("");
  assert.equal(adoptSessionCwd(c, "/w/proj"), true);
  assert.equal(c.cwd, "/w/proj");
  assert.equal(c.fileMentions.size, 1);
  assert.equal(c.mentions.size, 1);
  assert.notEqual(c.savedFileView, null);
});

test("the same cwd is a no-op", () => {
  const c = chat("/w/proj");
  assert.equal(adoptSessionCwd(c, "/w/proj"), false);
  assert.equal(adoptSessionCwd(c, ""), false);
  assert.equal(c.fileMentions.size, 1);
});

test("a move drops everything resolved against the old tree", async () => {
  const c = chat("/w/proj");
  c.fileOverlay = { path: "src", entries: [], preview: null, err: null, previewRaw: false };
  c.diffPane = { scope: "uncommitted", uncommitted: [] } as unknown as ChatState["diffPane"];

  assert.equal(adoptSessionCwd(c, "/w/other"), true);

  assert.equal(c.cwd, "/w/other");
  assert.equal(c.fileMentions.size, 0);
  assert.equal(c.fileMentionsVersion, 4);
  assert.equal(c.mentions.size, 0);
  assert.equal(c.savedFileView, null);
  await settle();
  // The open listing goes back to the new root, and git is asked again.
  const list = fetched.find((f) => f.url === "/api/files/list");
  assert.equal(list?.body.path, "");
  assert.ok(fetched.some((f) => f.url.endsWith("/uncommitted")));
});

test("a terminal _hydra_workspace phase moves the open chat and its row", () => {
  const c = chat("/w/proj");
  handleNotification({
    method: "session/update",
    params: {
      sessionId: "s1",
      update: { sessionUpdate: "_hydra_workspace", phase: "moved", cwd: "/w/other", previousCwd: "/w/proj" },
    },
  });
  assert.equal(c.cwd, "/w/other");
  assert.equal(state.sessions[0]!.cwd, "/w/other");
});

test("a progress phase moves nothing", () => {
  const c = chat("/w/proj");
  handleNotification({
    method: "session/update",
    params: { sessionId: "s1", update: { sessionUpdate: "_hydra_workspace", phase: "moving", cwd: "/w/other" } },
  });
  assert.equal(c.cwd, "/w/proj");
  assert.equal(c.fileMentions.size, 1);
});
