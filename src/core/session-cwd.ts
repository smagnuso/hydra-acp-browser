// A live session can change directory (`/hydra cd`, workspace enter/leave).
// ChatState.cwd is the base for every path a chat resolves, so it has to
// follow, and anything already resolved against the old directory has to go.

import { refreshDiff } from "./diff.js";
import { listFiles } from "./files.js";
import { notifyChange } from "./state.js";
import type { ChatState } from "./types.js";

// Returns whether anything changed. The first fill (a deep link that opened
// before any session list landed) only sets the field: nothing could have
// been resolved against an empty cwd.
export function adoptSessionCwd(c: ChatState, cwd: string): boolean {
  if (!cwd || c.cwd === cwd) {
    return false;
  }
  const moved = c.cwd !== "";
  c.cwd = cwd;
  if (!moved) {
    return true;
  }
  // Confirmed against the old tree; the next attach replay re-sends them
  // resolved against the new one.
  c.fileMentions = new Map();
  c.fileMentionsVersion += 1;
  // Picked from the old tree, so their relative paths would name a file in
  // the new one.
  c.mentions = new Map();
  c.savedFileView = null;
  if (c.fileOverlay) {
    void listFiles("");
  }
  if (c.diffPane) {
    c.diffPane.uncommitted = null;
    void refreshDiff();
  }
  notifyChange();
  return true;
}
