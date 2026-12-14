import { logger } from "../util/log.js";

const log = logger("hydra-rest");

export interface HydraWorkspaceInfo {
  path: string;
  sourceCwd: string;
  label: string;
  provider: string;
  snapshot?: string;
  vcs?: { kind: string; branch?: string };
  clean?: boolean;
}

export interface HydraSessionInfo {
  sessionId: string;
  cwd: string;
  // Set by the local daemon when this entry was merged in from a
  // federated peer's session list, naming the remote it lives on (see
  // cli's ForeignSessionCache). Present on GET /v1/sessions only:
  // GET /v1/sessions/<id> is forwarded to the peer, which answers about
  // its own session and so never reports itself as remote.
  remote?: string;
  // Hostname of the machine that exported the bundle this session was
  // imported from. Undefined for sessions created on this host.
  importedFromMachine?: string;
  // Local ACP agent's session id once an agent has bound this session
  // here. An imported session with no upstreamSessionId is a passive
  // mirror never attached locally — see foreignCwdOwner below.
  upstreamSessionId?: string;
  agentId: string | undefined;
  title: string | undefined;
  attachedClients: number;
  updatedAt: string;
  status: "warm" | "cold";
  busy: boolean;
  // Epoch ms when the in-flight turn began. Present only while `busy` is
  // true. Lets the session list order concurrently-busy sessions by when
  // each turn started instead of `updatedAt`, which advances on every
  // streamed delta and reshuffles the list mid-turn.
  turnStartedAt?: number;
  awaitingInput: boolean;
  // User-set sort weight, toggled with `*` in the TUI picker. Absent/0
  // = normal, any positive integer = high priority.
  priority?: number;
  tags?: string[];
  // Present only for a session running in an isolated workspace. Named
  // `workspace` on the wire (GET/POST /v1/sessions), not `workspaceInfo`
  // — that name is only used in the separate ACP `_meta["hydra-acp"]`
  // surface. See PROTOCOL.md's "Workspace isolation".
  workspace?: HydraWorkspaceInfo;
  // Present when isolation was requested and fell back to the source
  // tree. Live-only.
  workspaceError?: string;
}

// Name of the machine whose files a session's cwd actually belongs to, or
// undefined when the cwd is trustworthy as local. Two independent ways a
// session's cwd can point at another machine, both producing the same
// hazard for this server (it can only read its own disk): a live
// federated peer (remote set), or a bundle import nobody has forked into
// a real local cwd yet (importedFromMachine set, upstreamSessionId
// unset — importing a bundle only copies the conversation record, not
// the project's files, so cwd is still whatever the exporting machine
// had). Once the user forks it locally, upstreamSessionId gets set and
// cwd is a freshly-chosen real local path, correctly falling out of this
// check. Mirrors cli's own foreignCwdOwner (src/tui/bar/types.ts) and
// this file's own isDormantOnPeer-shaped check the UI already uses for
// picker labeling/host filtering (src/ui-classic/views.ts) — same signal, reused
// here for the surfaces that actually touch disk.
export function foreignCwdOwner(
  s: Pick<HydraSessionInfo, "remote" | "importedFromMachine" | "upstreamSessionId">,
): string | undefined {
  if (s.remote !== undefined) {
    return s.remote;
  }
  if (s.importedFromMachine !== undefined && !s.upstreamSessionId) {
    return s.importedFromMachine;
  }
  return undefined;
}

// See cli's PROTOCOL.md "Remotes" section — a federated peer daemon
// registered via `hydra remote add`. `status` reflects the daemon's
// own periodic liveness poll, not a check made by this call.
export interface HydraRemoteInfo {
  name: string;
  host: string;
  port: number;
  label?: string;
  expiresAt: string;
  addedAt: string;
  status?: "ok" | "unauthorized" | "unreachable" | "unknown";
  lastCheckedAt?: string;
}

export interface HydraAgentInfo {
  id: string;
  name?: string;
  version?: string;
  description?: string;
  // Whatever the registry exposes; passed through.
  [key: string]: unknown;
}

export interface HydraFileDiff {
  path: string;
  created?: boolean;
  hunks: unknown[];
}

export class HydraRestClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
  ) {}

  static forRequest(baseUrl: string, token: string): HydraRestClient {
    return new HydraRestClient(baseUrl, token);
  }

  get bearerToken(): string {
    return this.token;
  }

  private async json<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
    };
    const init: RequestInit = { method, headers };
    // Only set Content-Type when there's a body. Fastify v5 rejects
    // POST with Content-Type: application/json and an empty body
    // (FST_ERR_CTP_EMPTY_JSON_BODY), which broke bodyless POSTs like
    // /v1/sessions/:id/kill.
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const r = await fetch(`${this.baseUrl}${path}`, init);
    if (!r.ok) {
      const text = await r.text().catch(() => "");
      log.warn(`${method} ${path} → ${r.status} ${text.slice(0, 200)}`);
      throw new HydraRestError(r.status, `${method} ${path}: ${r.status}`);
    }
    if (r.status === 204) {
      return undefined as T;
    }
    // Some endpoints (killSession has been observed doing this) reply
    // success with an empty body on a status other than 204 — read as
    // text first and only parse if there's actually something there,
    // rather than assuming any non-204 2xx has a JSON body. r.json()
    // on an empty string throws "Unexpected end of JSON input", which
    // isn't a HydraRestError, so it was surfacing as a generic kill
    // failure even though the operation had already succeeded.
    const text = await r.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  async health(): Promise<{ status: string; version?: string }> {
    return this.json("GET", "/v1/health");
  }

  async listSessions(opts?: {
    cwd?: string;
    all?: boolean;
    // Cursor from a previous listSessions() response. When set, the
    // daemon returns every warm session plus only the cold ones changed
    // since, instead of statting and serializing every cold record on
    // disk — see PROTOCOL.md's GET /v1/sessions `since=`.
    since?: number;
  }): Promise<{ sessions: HydraSessionInfo[]; removed: string[]; cursor: number }> {
    const qs = new URLSearchParams();
    if (opts?.cwd) {
      qs.set("cwd", opts.cwd);
    }
    if (opts?.all) {
      qs.set("all", "true");
    }
    if (opts?.since !== undefined) {
      qs.set("since", String(opts.since));
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const result = await this.json<{
      sessions?: HydraSessionInfo[];
      removed?: string[];
      cursor?: number;
    }>("GET", `/v1/sessions${suffix}`);
    return {
      sessions: result.sessions ?? [],
      removed: result.removed ?? [],
      cursor: result.cursor ?? 0,
    };
  }

  // Opens the daemon's session list stream (PROTOCOL.md's
  // GET /v1/sessions/stream) and hands back the raw response so the caller
  // can pipe it on. Throws HydraRestError on a non-2xx, which includes the
  // 404 an older daemon answers with.
  async openSessionStream(opts: {
    // One session's row (GET /v1/sessions/:id/stream) instead of the list.
    sessionId?: string;
    since?: number;
    signal: AbortSignal;
  }): Promise<Response> {
    const qs = new URLSearchParams();
    if (opts.since !== undefined) {
      qs.set("since", String(opts.since));
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const path =
      opts.sessionId !== undefined
        ? `/v1/sessions/${encodeURIComponent(opts.sessionId)}/stream`
        : "/v1/sessions/stream";
    const r = await fetch(`${this.baseUrl}${path}${suffix}`, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "text/event-stream",
      },
      signal: opts.signal,
    });
    if (!r.ok || !r.body) {
      await r.body?.cancel().catch(() => undefined);
      throw new HydraRestError(
        r.status,
        `GET ${path}: ${r.status}`,
      );
    }
    return r;
  }

  // Single-session equivalent of listSessions — used to keep one
  // session's live metadata (title/cwd/model/workspace) fresh while a
  // client is viewing it, without paying to list and serialize every
  // other session on the install just to read one entry back out.
  async getSession(sessionId: string): Promise<HydraSessionInfo> {
    return this.json("GET", `/v1/sessions/${encodeURIComponent(sessionId)}`);
  }

  // One page of history older than `beforeSeq`, including archived
  // history that session/attach never replays. See PROTOCOL.md's
  // GET /v1/sessions/:id/history/page.
  async getHistoryPage(
    sessionId: string,
    opts: { beforeSeq: number; turns?: number },
  ): Promise<{ entries: unknown[]; hasMore: boolean }> {
    const q = new URLSearchParams({ beforeSeq: String(opts.beforeSeq) });
    if (opts.turns !== undefined) {
      q.set("turns", String(opts.turns));
    }
    return this.json(
      "GET",
      `/v1/sessions/${encodeURIComponent(sessionId)}/history/page?${q}`,
    );
  }

  // Per-file diff reconstructed from the session's recorded history. See
  // the daemon's GET /v1/sessions/:id/diff.
  async getSessionDiff(
    sessionId: string,
    opts: { fold?: boolean } = {},
  ): Promise<HydraFileDiff[]> {
    const q = opts.fold ? "?fold=true" : "";
    return this.json(
      "GET",
      `/v1/sessions/${encodeURIComponent(sessionId)}/diff${q}`,
    );
  }

  async killSession(sessionId: string): Promise<void> {
    await this.json(
      "POST",
      `/v1/sessions/${encodeURIComponent(sessionId)}/kill`,
    );
  }

  async compactSession(sessionId: string): Promise<void> {
    await this.json(
      "POST",
      `/v1/sessions/${encodeURIComponent(sessionId)}/compact`,
    );
  }

  // null clears back to normal priority — mirrors the daemon's own
  // PATCH contract (also used for rename), which treats null and 0
  // interchangeably as "clear".
  async setPriority(sessionId: string, priority: number | null): Promise<void> {
    await this.json(
      "PATCH",
      `/v1/sessions/${encodeURIComponent(sessionId)}`,
      { priority },
    );
  }

  // Replaces the whole tag set; [] clears. See PROTOCOL.md's tags body.
  async setTags(sessionId: string, tags: string[]): Promise<void> {
    await this.json(
      "PATCH",
      `/v1/sessions/${encodeURIComponent(sessionId)}`,
      { tags },
    );
  }

  // See PROTOCOL.md's `PATCH /v1/sessions/:id` "read state" body.
  async setRead(sessionId: string, read: boolean): Promise<void> {
    await this.json(
      "PATCH",
      `/v1/sessions/${encodeURIComponent(sessionId)}`,
      { read },
    );
  }

  // See PROTOCOL.md's `PATCH /v1/sessions/:id` "direct retitle" body.
  // Works on live and cold sessions.
  async setTitle(sessionId: string, title: string): Promise<void> {
    await this.json(
      "PATCH",
      `/v1/sessions/${encodeURIComponent(sessionId)}`,
      { title },
    );
  }

  async listAgents(): Promise<{ agents: HydraAgentInfo[] }> {
    return this.json("GET", "/v1/agents");
  }

  async listRemotes(): Promise<{ remotes: HydraRemoteInfo[] }> {
    return this.json("GET", "/v1/remotes");
  }

  // REST session creation — used only for `remote`-targeted creates
  // (see routes-sessions.ts's createSessionOnRemote). Local creates
  // still go through the WS session/new path so an initial prompt can
  // ride the same connection; a remote create sends its initial
  // prompt as a separate attach+prompt afterward instead, since the
  // WS forwarding path (cli's acp-forward.ts) already handles a
  // foreign sessionId transparently once one exists.
  async createSession(body: {
    cwd?: string;
    agentId?: string;
    remote?: string;
  }): Promise<{ sessionId: string; agentId?: string; cwd: string }> {
    return this.json("POST", "/v1/sessions", body);
  }

  // Register a one-shot HTTP callback for a specific prompt's turn
  // completion (see cli's turn-notify.ts / PROTOCOL.md). `already_terminal`
  // means the turn had already finished by the time this landed — the
  // caller should treat that as an immediate completion rather than
  // waiting on a callback that will never come.
  async registerTurnNotify(
    sessionId: string,
    messageId: string,
    callbackUrl: string,
    secret: string,
  ): Promise<{ status: "registered" | "already_terminal"; stopReason?: string }> {
    return this.json(
      "POST",
      `/v1/sessions/${encodeURIComponent(sessionId)}/prompt/${encodeURIComponent(messageId)}/notify`,
      { callbackUrl, secret },
    );
  }

  async getConfig(): Promise<{ defaultAgent: string; defaultCwd: string }> {
    return this.json("GET", "/v1/config");
  }

  // Fetch the raw response so the proxy can stream the JSON body straight
  // to the client and forward the daemon's Content-Disposition filename.
  // Throws HydraRestError on non-2xx. Caller is responsible for consuming
  // (or piping) response.body.
  async fetchExport(sessionId: string): Promise<Response> {
    const r = await fetch(
      `${this.baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/export`,
      { headers: { Authorization: `Bearer ${this.token}` } },
    );
    if (!r.ok) {
      const text = await r.text().catch(() => "");
      log.warn(
        `GET /v1/sessions/${sessionId}/export → ${r.status} ${text.slice(0, 200)}`,
      );
      throw new HydraRestError(
        r.status,
        `GET /v1/sessions/:id/export: ${r.status}`,
      );
    }
    return r;
  }

  async importBundle(
    bundle: unknown,
    opts: { replace?: boolean } = {},
  ): Promise<{
    sessionId: string;
    importedFromSessionId: string;
    replaced: boolean;
  }> {
    return this.json("POST", "/v1/sessions/import", {
      bundle,
      replace: opts.replace === true,
    });
  }
}

export class HydraRestError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HydraRestError";
  }
}
