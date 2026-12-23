import { stat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { PathScopeError, resolveScopedPath } from "./routes-files.js";
import { isEditedPath, recordEditedPath } from "./session-files.js";

export interface FileMention {
  raw: string;
  // What the viewer should open: relative to the session cwd for a file
  // inside the project, absolute for an edited file outside it.
  relPath: string;
  line?: number;
  lineEnd?: number;
}

interface Candidate {
  raw: string;
  path: string;
  line?: number;
  lineEnd?: number;
}

// Path-ish runs of text. Deliberately loose: the stat check below is the
// real filter, so a prose match like "e.g." costs one syscall and is
// then dropped. ":" is only admitted as a trailing ":line[:col]" so a
// URL splits into pieces that can never resolve inside the cwd.
const TOKEN_RE = /[A-Za-z0-9_@./+#-]{2,}(?::\d+){0,2}/g;
// A Windows absolute path (`C:\...` or `C:/...`) never matches TOKEN_RE
// above: backslash isn't a token character, and the drive letter's
// colon isn't a line-suffix colon. Scanned separately, since the server
// this runs in can itself be the Windows host, so a cwd-relative mention
// can arrive already in that form. LINE_SUFFIX_RE below still finds a
// real ":line" suffix on the result, since it matches the LAST eligible
// colon, never the drive letter's.
const WINDOWS_ABS_TOKEN_RE = /[A-Za-z]:[\\/][^\s"'<>|]{1,510}/g;
// Taken whole, so `raw` equals the URL of an authored [text](file://...) link.
const FILE_URI_RE = /file:\/\/[^\s"'`<>()[\]]+/gi;
const LINE_SUFFIX_RE = /^(.+?)(?::(\d+))(?::\d+)?$/;
// GitHub-style fragment, the form the file-links skill tells agents to
// emit and the TUI already parses (cli's screen.ts:5096). Matching is
// identical to the TUI's; we additionally capture the range end.
const LINE_FRAGMENT_RE = /^(.*?)#L(\d+)(?:-L?(\d+))?$/;
// Trailing punctuation nearly always belongs to the sentence, not the
// path — same reasoning (and same shape) as linkifyPlain's URL trim.
const TRAILING_PUNCT_RE = /[.,;:!?)\]}'"]+$/;
const MAX_CANDIDATE_LENGTH = 512;

// Either a path separator or a dot-extension starting with a letter. The
// letter requirement is what keeps version strings ("1.2.3") and bare
// decimals out, while still admitting a lone "README.md".
function qualifies(path: string): boolean {
  if (path.length === 0 || path.length > MAX_CANDIDATE_LENGTH) return false;
  if (/^[./]+$/.test(path)) return false;
  if (path.includes("/") || path.includes("\\")) return true;
  return /\.[A-Za-z][A-Za-z0-9]*$/.test(path);
}

export function extractCandidates(text: string): Candidate[] {
  const out: Candidate[] = [];
  for (const m of text.matchAll(FILE_URI_RE)) {
    const candidate = parseFileUri(m[0].replace(TRAILING_PUNCT_RE, ""));
    if (candidate) out.push(candidate);
  }
  // Otherwise the scans below would also match fragments of each URI.
  text = text.replace(FILE_URI_RE, " ");
  for (const m of text.matchAll(TOKEN_RE)) {
    const token = m[0].replace(TRAILING_PUNCT_RE, "");
    const candidate = parseCandidate(token);
    if (candidate) out.push(candidate);
  }
  for (const m of text.matchAll(WINDOWS_ABS_TOKEN_RE)) {
    const token = m[0].replace(TRAILING_PUNCT_RE, "");
    const candidate = parseCandidate(token);
    if (candidate) out.push(candidate);
  }
  return out;
}

function parseFileUri(uri: string): Candidate | null {
  const candidate = parseCandidate(uri.slice("file://".length).replace(/^[^/]*/, ""));
  if (!candidate) return null;
  let path = candidate.path;
  try {
    path = decodeURIComponent(path);
  } catch {
    // A literal "%" in an unencoded path.
  }
  return { ...candidate, raw: uri, path: path.replace(/^\/(?=[A-Za-z]:)/, "") };
}

function parseCandidate(token: string): Candidate | null {
  const frag = LINE_FRAGMENT_RE.exec(token);
  if (frag) {
    const path = frag[1]!;
    if (!qualifies(path)) return null;
    const end = frag[3];
    return {
      raw: token,
      path,
      line: Number(frag[2]),
      ...(end === undefined ? {} : { lineEnd: Number(end) }),
    };
  }
  // A "#" that isn't a #L fragment means this isn't a path reference.
  if (token.includes("#")) return null;
  const suffix = LINE_SUFFIX_RE.exec(token);
  const path = suffix ? suffix[1]! : token;
  if (!qualifies(path)) return null;
  return suffix
    ? { raw: token, path, line: Number(suffix[2]) }
    : { raw: token, path };
}

// Paths this tool call edited, read the same way the client's
// extractEditDiff reads them: a content[] diff block, or the tool's raw
// input. Feeds session-files.ts's allowlist, so it is deliberately
// conservative — a Read or Grep that merely names a path must not make
// that path readable, hence the isWrite check below.
export function extractEditedPaths(update: unknown): string[] {
  if (!update || typeof update !== "object") return [];
  const u = update as Record<string, unknown>;
  const out: string[] = [];
  const content = u.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "diff" && typeof b.path === "string" && b.path) out.push(b.path);
    }
  }
  // Multi-file patch tools (opencode's apply_patch) name what they changed
  // only in rawOutput.metadata.files[]. A `patch` on the entry is what marks
  // it as a mutation, as opposed to some tool that merely lists paths.
  const rawOutput = u.rawOutput;
  if (rawOutput && typeof rawOutput === "object") {
    const metadata = (rawOutput as Record<string, unknown>).metadata;
    const files =
      metadata && typeof metadata === "object"
        ? (metadata as Record<string, unknown>).files
        : undefined;
    if (Array.isArray(files)) {
      for (const f of files) {
        if (!f || typeof f !== "object") continue;
        const e = f as Record<string, unknown>;
        if (typeof e.filePath === "string" && e.filePath && e.patch !== undefined) {
          out.push(e.filePath);
        }
      }
    }
  }
  const rawInput = u.rawInput;
  if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    const r = rawInput as Record<string, unknown>;
    const isWrite =
      typeof r.old_string === "string" ||
      typeof r.oldString === "string" ||
      typeof r.content === "string";
    if (isWrite) {
      for (const key of ["file_path", "filePath", "path"]) {
        const v = r[key];
        if (typeof v === "string" && v) out.push(v);
      }
    }
  }
  return out;
}

// Mirrors routes-files.ts's IMAGE_MIME_BY_EXT — kept separate since that
// module can't import server route internals and vice versa.
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp)$/i;

// Paths a resource_link content block points at (an agent-saved
// screenshot/diagram referenced by path rather than inlined as base64),
// restricted to image extensions since this feeds the same allowlist as
// extractEditedPaths and should stay just as conservative: naming a path
// in a resource_link must not make an arbitrary file on the daemon's host
// readable, only the image that block is actually for.
export function extractResourceLinkImagePaths(content: unknown): string[] {
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!node || typeof node !== "object") return;
    const b = node as Record<string, unknown>;
    if (b.type === "resource_link") {
      const path = typeof b.uri === "string" ? b.uri : typeof b.name === "string" ? b.name : undefined;
      if (path && IMAGE_EXT_RE.test(path)) out.push(path);
    }
    if (b.content !== undefined) walk(b.content);
  };
  walk(content);
  return out;
}

// Best-effort flatten of an ACP content blob, mirroring the client's
// contentToText. Duplicated rather than imported so the server bundle
// doesn't pull in the UI's markdown module.
export function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(contentToText).join("");
  if (content && typeof content === "object") {
    const c = content as Record<string, unknown>;
    if (typeof c.text === "string") return c.text;
    if (typeof c.content === "string") return c.content;
  }
  return "";
}

// Candidates from agent message text that resolve to a real, openable file.
export async function findFileMentions(
  sessionId: string,
  cwd: string,
  text: string,
): Promise<FileMention[]> {
  const candidates = extractCandidates(text);
  if (candidates.length === 0) return [];
  let cwdReal: string;
  try {
    cwdReal = await realpath(cwd);
  } catch {
    return [];
  }
  const mentions: FileMention[] = [];
  const emitted = new Set<string>();
  // Scoped to this scan only: one file mentioned twenty times costs one
  // stat, and nothing survives the call, so a file created or deleted
  // mid-session is re-checked on the next turn.
  const resolved = new Map<string, string | null>();
  for (const c of candidates) {
    if (emitted.has(c.raw)) continue;
    emitted.add(c.raw);
    let relPath = resolved.get(c.path);
    if (relPath === undefined) {
      relPath = await resolveForViewer(sessionId, cwd, cwdReal, c.path);
      resolved.set(c.path, relPath);
    }
    if (relPath === null) continue;
    mentions.push({
      raw: c.raw,
      relPath,
      ...(c.line === undefined ? {} : { line: c.line }),
      ...(c.lineEnd === undefined ? {} : { lineEnd: c.lineEnd }),
    });
  }
  return mentions;
}

// The path the viewer should open, or null when this candidate isn't
// linkable. Relative to cwd for a file inside the project; absolute for
// one outside it that the agent named by full path or this session edited,
// which the read route permits by the same allowlist (session-files.ts).
async function resolveForViewer(
  sessionId: string,
  cwd: string,
  cwdReal: string,
  path: string,
): Promise<string | null> {
  let real: string;
  try {
    real = await resolveScopedPath(cwd, path);
  } catch (err) {
    if (!(err instanceof PathScopeError)) return null;
    // Resolved against the session's cwd, not the server process's, so a
    // relative mention like ../scan.md is checked as the file the reader
    // actually meant.
    const abs = resolve(cwdReal, path);
    // A full path the agent wrote is openable wherever it is; a relative one
    // that escapes the cwd still needs the session to have edited the file.
    const named = isAbsolute(path);
    if (!named && !(await isEditedPath(sessionId, abs))) return null;
    if (!(await isReadableFile(abs))) return null;
    if (named) recordEditedPath(sessionId, abs);
    return abs;
  }
  if (!(await isReadableFile(real))) return null;
  const rel = relative(cwdReal, real);
  if (!rel || rel.startsWith("..")) return null;
  // relative() uses the platform separator; relPath is a URL-ish path
  // the client and tests expect in forward-slash form on every OS.
  return rel.split(sep).join("/");
}

async function isReadableFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    // ENOENT, EACCES — not linkable, and the caller needn't tell them apart.
    return false;
  }
}
