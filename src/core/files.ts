// File browser model: the per-chat overlay state (directory listing,
// windowed preview, remembered view) and the fetches that feed it. A UI
// renders `ChatState.fileOverlay` and calls these; view-only behavior
// (focus, scroll anchoring) goes through uiHooks.

import { api } from "./api.js";
import { uiHooks } from "./hooks.js";
import { state, notifyChange } from "./state.js";
import { editAnchor, type EditAnchor } from "./edit-diff.js";
import { attachmentSrc } from "./attachments.js";
import { isAbsolutePath, lastSeparator, pathBelow } from "./path-text.js";
import type { ChatState, FileEntry, FileOverlayState } from "./types.js";

// How far a paging pill moves. Smaller than the server's window so the
// new slice overlaps the old one and you don't lose your place.
export const WINDOW_PAGE_LINES = 400;

// Total lines allowed in the DOM at once. Extending past this trims the
// far end, so a long scroll through a 300k-line file costs a bounded
// number of gutter rows rather than all of them.
const MAX_RENDERED_LINES = 1500;

// Start a window a little above the line being aimed at, so the target
// has context above it rather than sitting on the top edge. Mirrors the
// server's own locate behaviour.
const WINDOW_LEAD_LINES = 200;

// Rendered markdown needs the whole file in hand, so ask for the
// server's largest window rather than its 500-line default.
const MARKDOWN_WINDOW_LINES = 4000;

export function windowStartFor(line: number): number {
  return Math.max(1, line - WINDOW_LEAD_LINES);
}

export function relativeToCwd(cwd: string, path: string): string {
  if (!cwd || !isAbsolutePath(path)) {
    return path;
  }
  return pathBelow(cwd, path) ?? path;
}

export type ReadWindow = {
  content: string;
  fromLine?: number;
  hasMore?: boolean;
  matchedLine?: number;
};

export function isMarkdownPath(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return ext === "md" || ext === "markdown";
}

// Mirrors routes-files.ts's IMAGE_MIME_BY_EXT (the server's word on what
// /api/files/image will actually serve), kept separate since the UI
// bundle can't import server route internals.
export function isImagePath(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"].includes(ext);
}

export function imageUrl(sessionId: string, path: string): string {
  return `/api/files/image?sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(path)}`;
}

export function openFiles(): void {
  const c = state.current;
  if (!c) return;
  c.forwardPanes = [];
  uiHooks.beforeFileOverlayOpen();
  const saved = c.savedFileView;
  c.fileOverlay = {
    path: "",
    entries: [],
    preview: null,
    err: null,
    previewRaw: saved?.previewRaw ?? false,
  };
  notifyChange();
  uiHooks.afterFileOverlayOpen();
  if (saved?.previewPath) {
    // Fetch the directory listing and the remembered file's content
    // together and settle into a single render, rather than listFiles
    // then readFile in sequence, each renders on its own, and the
    // listing's and a file preview's very different shapes (a row list
    // vs. code/markdown) made that sequence visibly flicker/resize on
    // reopen.
    void restoreFileView(c, saved.dirPath, saved.previewPath, saved.previewRaw);
  } else {
    void listFiles(saved?.dirPath ?? "");
  }
}

// Opens the Files overlay straight into a full-size view of one image -
// what tapping a chat image bubble does, so "the agent looked at this"
// and "let me look at it too" land on the exact same view. No directory
// listing fetch: the image's path is routinely outside cwd (a /tmp
// scratch dir), where /api/files/list would 400, and there's nothing
// useful "back to listing" needs beyond closing the preview. path is
// omitted for a pasted/sent prompt image, there's no file on the
// daemon's host to name, only the data: URI already in url.
function previewForImage(c: ChatState, url: string, path?: string): FileOverlayState["preview"] {
  const group = findImageGroup(c, url);
  const name = path === undefined ? group?.items[group.index]?.name : undefined;
  const gallery = group && group.items.length > 1 ? group : undefined;
  return { path, name, isImage: true, url, gallery };
}

export function openImagePreviewAt(c: ChatState, url: string, path?: string): void {
  c.forwardPanes = [];
  uiHooks.beforeFileOverlayOpen();
  const saved = c.savedFileView;
  c.fileOverlay = {
    path: "",
    entries: [],
    preview: previewForImage(c, url, path),
    err: null,
    previewRaw: false,
  };
  notifyChange();
  uiHooks.afterFileOverlayOpen();
}

type GalleryItem = { url: string; path?: string; name?: string };

const pad2 = (n: number): string => String(n).padStart(2, "0");

// Pasted images carry no filename, so one is derived from the prompt's send
// time; stable across reloads because sentAt comes from the daemon.
function pastedName(sentAt: number | undefined, n: number, mimeType: string): string {
  const ext = (mimeType.split("/")[1] ?? "png").replace("jpeg", "jpg").replace(/\+.*/, "");
  if (sentAt === undefined) {
    return `pasted-image-${n}.${ext}`;
  }
  const d = new Date(sentAt);
  const stamp = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  return `pasted-${stamp}-${n}.${ext}`;
}

// Siblings of the clicked image: pasted prompt images if it is one,
// otherwise the agent's images.
function findImageGroup(c: ChatState, url: string): { items: GalleryItem[]; index: number } | undefined {
  const groups: GalleryItem[][] = [[], []];
  for (const item of c.log) {
    if (item.kind === "stream" && item.role === "user" && item.attachments) {
      item.attachments.forEach((a, i) => {
        groups[0]!.push({ url: attachmentSrc(a), path: a.path, name: pastedName(item.sentAt, i + 1, a.mimeType) });
      });
    } else if (item.kind === "image") {
      for (const a of item.attachments) {
        groups[1]!.push({ url: attachmentSrc(a), path: a.path });
      }
    }
  }
  const items = groups.find((g) => g.some((i) => i.url === url));
  return items ? { items, index: items.findIndex((i) => i.url === url) } : undefined;
}

// Steps the open gallery image by delta, clamped at the ends.
export function stepImagePreview(delta: number): void {
  const fo = state.current?.fileOverlay;
  const pv = fo?.preview;
  if (!fo || !pv || !("isImage" in pv) || !pv.gallery) {
    return;
  }
  const { items, index } = pv.gallery;
  const next = Math.min(items.length - 1, Math.max(0, index + delta));
  if (next === index) {
    return;
  }
  const it = items[next]!;
  fo.preview = { path: it.path, name: it.name, isImage: true, url: it.url, gallery: { items, index: next } };
  notifyChange();
}

export async function restoreFileView(
  c: ChatState,
  dirPath: string,
  previewPath: string,
  previewRaw: boolean,
  scrollToLine?: number,
  scrollToLineEnd?: number,
  // Set instead of an explicit line when the target has to be recovered
  // from the file's own content (an edit block whose tool call carried no
  // locations[0].line). Resolved here, once, against the content we were
  // already fetching to display, so it costs no extra read, and nothing
  // is computed for edits nobody clicks.
  locate?: EditAnchor,
): Promise<void> {
  const isImage = isImagePath(previewPath);
  const [listResult, readResult] = await Promise.allSettled([
    api<{ path: string; entries?: FileEntry[] }>("/api/files/list", {
      method: "POST",
      body: JSON.stringify({ sessionId: c.sessionId, path: dirPath }),
    }),
    // /api/files/read 415s on binary, so there's nothing worth asking for
    // an image path, the <img> tag fetches /api/files/image itself.
    isImage
      ? Promise.resolve({ content: "" } as ReadWindow)
      : api<ReadWindow>("/api/files/read", {
          method: "POST",
          body: JSON.stringify({
            sessionId: c.sessionId,
            path: previewPath,
            // Centre the window on whatever we're aiming at, so a link into
            // a large file lands on its lines rather than its first page.
            ...(locate ? { locate: locate.anchor } : {}),
            ...(locate || scrollToLine === undefined ? {} : { fromLine: windowStartFor(scrollToLine) }),
            ...(isMarkdownPath(previewPath) && !locate && scrollToLine === undefined
              ? { lineCount: MARKDOWN_WINDOW_LINES }
              : {}),
          }),
        }),
  ]);
  if (state.current !== c || !c.fileOverlay) return;
  let from = scrollToLine;
  let to = scrollToLineEnd;
  // The server resolves the anchor now and reports which line it hit,
  // because the client only holds a window of the file and can no longer
  // search it.
  if (!isImage && from === undefined && locate && readResult.status === "fulfilled") {
    const matched = readResult.value.matchedLine;
    if (typeof matched === "number") {
      from = matched;
      to = matched + locate.span - 1;
    }
  }
  const listErr = listResult.status === "rejected" ? (listResult.reason as Error).message : null;
  const readErr = !isImage && readResult.status === "rejected" ? (readResult.reason as Error).message : null;
  c.fileOverlay = {
    path: listResult.status === "fulfilled" ? listResult.value.path : dirPath,
    entries: listResult.status === "fulfilled" ? listResult.value.entries ?? [] : [],
    preview: isImage
      ? { path: previewPath, isImage: true, url: imageUrl(c.sessionId, previewPath) }
      : readResult.status === "fulfilled"
        ? {
            path: previewPath,
            content: readResult.value.content,
            fromLine: readResult.value.fromLine ?? 1,
            hasMore: readResult.value.hasMore ?? false,
          }
        : null,
    err: readErr ?? listErr,
    previewRaw,
    // highlightLine is set here rather than where the scroll is consumed
    // below: the gutter is built earlier in that same render pass, so
    // setting it there would only tint on some later, incidental render.
    ...(from === undefined ? {} : { scrollToLine: from, highlightLine: from }),
    ...(to === undefined ? {} : { highlightLineEnd: to }),
  };
  notifyChange();
}

// Entry point for a file-mention link in the transcript. Goes straight
// to the file rather than making the user walk the directory tree, and
// carries the target line through to renderFileOverlay.
export function openFileAtLine(
  c: ChatState,
  rawPath: string,
  line?: number,
  lineEnd?: number,
  locate?: EditAnchor,
): void {
  // An edit block's path is always absolute in practice. Inside the cwd
  // it's folded to a relative one, because the breadcrumb and
  // savedFileView elsewhere in the overlay are cwd-relative and an
  // absolute path eats the whole width of a phone.
  uiHooks.beforeFileOverlayOpen();
  c.forwardPanes = [];
  const path = relativeToCwd(c.cwd, rawPath);
  const outsideCwd = isAbsolutePath(path);
  // A file outside the cwd is readable only because this session edited
  // it (the server's per-file allowlist); its *directory* is not
  // listable, and asking would fail the listing half of the fetch below
  // and surface an error over a preview that loaded fine. Root the
  // listing at the cwd instead, so "back to listing" still goes
  // somewhere sensible.
  const slash = lastSeparator(path);
  const dirPath = outsideCwd || slash === -1 ? "" : path.slice(0, slash);
  // A markdown file renders as prose by default, and that view has no
  // line gutter at all, so a line request has to force source view or
  // it would silently fail to scroll.
  const previewRaw = (line !== undefined || locate !== undefined) && isMarkdownPath(path);
  c.fileOverlay = {
    path: dirPath,
    entries: [],
    preview: null,
    err: null,
    previewRaw,
  };
  notifyChange();
  uiHooks.afterFileOverlayOpen();
  void restoreFileView(c, dirPath, path, previewRaw, line, lineEnd, locate);

}

// Anchor for an edit block's header link, looked up at click time so the
// diff text never has to ride along in the DOM.
export function editAnchorForToolCall(c: ChatState, toolCallId: string): EditAnchor | undefined {
  for (const entry of c.log) {
    if (entry.kind === "edit-diff" && entry.toolCallId === toolCallId) {
      return editAnchor(entry.diff) ?? undefined;
    }
  }
  return undefined;
}

export async function togglePreviewRaw(): Promise<void> {
  const c = state.current;
  const fo = c?.fileOverlay;
  if (!c || !fo) return;
  fo.previewRaw = !fo.previewRaw;
  const pv = fo.preview;
  const windowed = pv && "content" in pv && (pv.fromLine > 1 || pv.hasMore);
  if (fo.previewRaw || !pv || !("content" in pv) || !windowed || !isMarkdownPath(pv.path)) {
    notifyChange();
    return;
  }
  // Rendering needs the whole file, so reload it from the top.
  notifyChange();
  try {
    const data = await api<ReadWindow>("/api/files/read", {
      method: "POST",
      body: JSON.stringify({
        sessionId: c.sessionId,
        path: pv.path,
        fromLine: 1,
        lineCount: MARKDOWN_WINDOW_LINES,
      }),
    });
    if (state.current !== c || c.fileOverlay !== fo || fo.preview !== pv) return;
    fo.preview = {
      path: pv.path,
      content: data.content,
      fromLine: data.fromLine ?? 1,
      hasMore: data.hasMore ?? false,
    };
  } catch (err) {
    if (state.current !== c || c.fileOverlay !== fo) return;
    fo.err = (err as Error).message;
  }
  notifyChange();
}

export async function listFiles(p: string): Promise<void> {
  if (!state.current) return;
  try {
    const data = await api<{ path: string; entries?: FileEntry[] }>(
      "/api/files/list",
      {
        method: "POST",
        body: JSON.stringify({ sessionId: state.current.sessionId, path: p }),
      },
    );
    state.current.fileOverlay = {
      path: data.path,
      entries: data.entries ?? [],
      preview: null,
      err: null,
      previewRaw: false,
    };
    notifyChange();
  } catch (err) {
    state.current.fileOverlay = {
      path: p,
      entries: [],
      preview: null,
      err: (err as Error).message,
      previewRaw: false,
    };
    notifyChange();
  }
}

// Grows the on-screen window in one direction. Appending downward needs
// no correction, content below the reader doesn't move them, but
// prepending does, which is what keepLine is for.
let windowLoadInFlight = false;

export async function extendFileWindow(direction: "up" | "down"): Promise<void> {
  const c = state.current;
  const fo = c?.fileOverlay;
  const preview = fo?.preview;
  if (!c || !fo || !preview || !("content" in preview) || windowLoadInFlight) return;
  const lines = preview.content.split("\n");
  const firstLine = preview.fromLine;
  const lastLine = firstLine + lines.length - 1;
  if (direction === "up" && firstLine <= 1) return;
  if (direction === "down" && !preview.hasMore) return;

  const anchor = uiHooks.captureFileAnchor(firstLine);

  const fromLine =
    direction === "up" ? Math.max(1, firstLine - WINDOW_PAGE_LINES) : lastLine + 1;
  // Upward asks for exactly the gap, so the slices abut without overlap.
  const lineCount = direction === "up" ? firstLine - fromLine : WINDOW_PAGE_LINES;
  windowLoadInFlight = true;
  try {
    const data = await api<ReadWindow>("/api/files/read", {
      method: "POST",
      body: JSON.stringify({ sessionId: c.sessionId, path: preview.path, fromLine, lineCount }),
    });
    if (state.current !== c || c.fileOverlay !== fo || fo.preview !== preview) return;
    // "".split("\n") is [""], not [], so an empty slice would append a
    // phantom numbered line. Reachable when the file shrank between the
    // two reads: hasMore was true when sampled, and the follow-up
    // request now lands past the new EOF.
    if (data.content.length === 0) {
      fo.preview = { ...preview, hasMore: false };
      notifyChange();
      return;
    }
    const added = data.content.split("\n");
    let merged = direction === "up" ? [...added, ...lines] : [...lines, ...added];
    let newFrom = direction === "up" ? (data.fromLine ?? fromLine) : firstLine;
    // Trimming the bottom puts lines back beyond the window, so it has
    // to re-arm hasMore. Getting this wrong stranded the tail of the
    // file: scroll up from the end, the bottom is trimmed, hasMore
    // stays false from when we really were at EOF, and scrolling back
    // down does nothing forever. The two directions are asymmetric
    // because "more above" is derived from fromLine and so is always
    // right, while "more below" is a carried flag a trim invalidates.
    let trimmedBottom = false;
    if (merged.length > MAX_RENDERED_LINES) {
      // Trim the end the reader is moving away from.
      if (direction === "down") {
        const drop = merged.length - MAX_RENDERED_LINES;
        merged = merged.slice(drop);
        newFrom += drop;
      } else {
        merged = merged.slice(0, MAX_RENDERED_LINES);
        trimmedBottom = true;
      }
    }
    fo.preview = {
      path: preview.path,
      content: merged.join("\n"),
      fromLine: newFrom,
      hasMore:
        direction === "down"
          ? (data.hasMore ?? false)
          : preview.hasMore || trimmedBottom,
    };
    fo.err = null;
    // Only meaningful if the anchor survived the trim; otherwise the
    // reader was nowhere near the part that moved.
    if (anchor && anchor.line >= newFrom && anchor.line < newFrom + merged.length) {
      fo.keepLine = anchor;
    }
  } catch (err) {
    if (state.current !== c || c.fileOverlay !== fo) return;
    fo.err = (err as Error).message;
  } finally {
    windowLoadInFlight = false;
  }
  notifyChange();
}

export async function readFile(p: string): Promise<void> {
  if (!state.current) return;
  if (isImagePath(p)) {
    // /api/files/read 415s on binary, so there's nothing to await here -
    // the <img> tag fetches /api/files/image itself, same as a chat image
    // bubble.
    const fo = state.current.fileOverlay!;
    state.current.fileOverlay = {
      ...fo,
      preview: { path: p, isImage: true, url: imageUrl(state.current.sessionId, p) },
      err: null,
    };
    notifyChange();
    return;
  }
  try {
    const data = await api<ReadWindow>("/api/files/read", {
      method: "POST",
      body: JSON.stringify({ sessionId: state.current.sessionId, path: p }),
    });
    const fo = state.current.fileOverlay!;
    state.current.fileOverlay = {
      path: fo.path,
      entries: fo.entries,
      preview: {
        path: p,
        content: data.content,
        fromLine: data.fromLine ?? 1,
        hasMore: data.hasMore ?? false,
      },
      err: null,
      previewRaw: false,
    };
    notifyChange();
  } catch (err) {
    if (state.current.fileOverlay) {
      state.current.fileOverlay = {
        ...state.current.fileOverlay,
        err: (err as Error).message,
      };
    }
    notifyChange();
  }
}

export function closeFiles(): void {
  const c = state.current;
  if (!c) return;
  const fo = c.fileOverlay;
  if (fo) {
    c.savedFileView = {
      dirPath: fo.path,
      previewPath: fo.preview?.path ?? null,
      previewRaw: fo.previewRaw,
    };
  }
  c.savedFileOverlay = fo;
  c.fileOverlay = null;
  uiHooks.fileOverlayClosing();
  notifyChange();
}

export function navigateFile(entry: FileEntry): void {
  if (!state.current?.fileOverlay) return;
  const fo = state.current.fileOverlay;
  const childPath = fo.path ? `${fo.path}/${entry.name}` : entry.name;
  if (entry.kind === "dir") {
    void listFiles(childPath);
  } else if (entry.kind === "file") {
    void readFile(childPath);
  }
}

export function closeFilePreview(): void {
  if (!state.current?.fileOverlay) return;
  state.current.fileOverlay.preview = null;
  notifyChange();
}

