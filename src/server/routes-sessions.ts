import { homedir } from "node:os";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { HydraRestClient, HydraRestError } from "../hydra/client.js";
import { UpstreamConnection, runInitialize } from "../hydra/ws.js";
import { expandTilde } from "../util/home-path.js";
import { logger } from "../util/log.js";
import type { ServerContext } from "./http.js";
import { recordEditedPath } from "./session-files.js";

function clientFor(ctx: ServerContext, request: FastifyRequest): HydraRestClient {
  // Prefer the per-user session token from the hb_session cookie. Fall
  // back to the service token (env-injected by hydra) for paths that
  // skip auth — currently just /api/health, which the SPA polls before
  // it has a session.
  const token = request.sessionToken ?? ctx.config.hydraToken;
  return HydraRestClient.forRequest(ctx.config.hydraDaemonUrl, token);
}

export function expandHome(p: string): string {
  return expandTilde(p, homedir());
}

const log = logger("routes-sessions");

interface CreateSessionBody {
  cwd?: string;
  agentId?: string;
  name?: string;
  prompt?: string;
  // Create directly on the federated peer registered under this name
  // instead of locally — see createSessionOnRemote.
  remote?: string;
}

interface KillBody {
  sessionId?: string;
}

// Drop the redundant "hydra_session_" prefix from the daemon's
// Content-Disposition filename so downloads show the short session id.
// Falls back to a synthesized name if parsing fails.
function rewriteExportDisposition(disposition: string, id: string): string {
  const shortId = id.replace(/^hydra_session_/, "");
  const fallback = `attachment; filename="${shortId}.hydra"`;
  const match = disposition.match(/filename\*?=("[^"]+"|[^;]+)/i);
  if (!match || !match[1]) return fallback;
  const raw = match[1].replace(/^"|"$/g, "");
  const stripped = raw.replace(/hydra_session_/, "");
  if (stripped === raw) return disposition;
  return `attachment; filename="${stripped}"`;
}

export function registerSessionRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
): void {
  app.get(
    "/api/health",
    { config: { skipAuth: true } },
    async (request, reply) => {
      try {
        const upstream = await clientFor(ctx, request).health();
        reply.send({ status: "ok", upstream });
      } catch (err) {
        reply
          .code(502)
          .send({ status: "degraded", error: (err as Error).message });
      }
    },
  );

  app.get("/api/sessions", async (request, reply) => {
    const query = request.query as
      | { cwd?: string; all?: string; since?: string }
      | undefined;
    const all = query?.all === "true" || query?.all === "1";
    // `since=<cursor>`: pass straight through to the daemon (see
    // HydraRestClient.listSessions). Malformed values are forwarded as-is
    // and let the daemon's own 400 surface, rather than duplicating its
    // validation here.
    const since = query?.since !== undefined ? Number(query.since) : undefined;
    try {
      const result = await clientFor(ctx, request).listSessions({
        cwd: query?.cwd,
        all,
        since,
      });
      reply.send(result);
    } catch (err) {
      const status = err instanceof HydraRestError ? err.status : 502;
      reply.code(status).send({ error: (err as Error).message });
    }
  });

  // Pipes a daemon stream through to the SPA byte for byte; the SPA parses
  // the frames. The daemon's own status (404 from an older daemon, or for an
  // unknown session) is passed through so the SPA can fall back to polling.
  const relayStream = async (
    request: FastifyRequest,
    reply: FastifyReply,
    open: (signal: AbortSignal) => Promise<Response>,
  ): Promise<FastifyReply> => {
    const upstream = new AbortController();
    request.raw.on("close", () => upstream.abort());
    let response: Response;
    try {
      response = await open(upstream.signal);
    } catch (err) {
      const status = err instanceof HydraRestError ? err.status : 502;
      reply.code(status).send({ error: (err as Error).message });
      return reply;
    }
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.on("close", () => upstream.abort());
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        if (!res.write(chunk)) {
          await new Promise<void>((resolve) => res.once("drain", resolve));
        }
      }
    } catch {
      // Upstream ended or the client left; either way this relay is done.
    } finally {
      if (!res.writableEnded) {
        res.end();
      }
    }
    return reply;
  };

  // The daemon's session list stream, so the SPA gets pushes instead of
  // polling.
  app.get("/api/sessions/stream", async (request, reply) => {
    const query = request.query as { since?: string } | undefined;
    const since = query?.since !== undefined ? Number(query.since) : undefined;
    return relayStream(request, reply, (signal) =>
      clientFor(ctx, request).openSessionStream({ since, signal }),
    );
  });

  // One session's row, for the narrow chat view that shows a single session.
  app.get("/api/sessions/:id/stream", async (request, reply) => {
    const id = (request.params as { id: string }).id;
    return relayStream(request, reply, (signal) =>
      clientFor(ctx, request).openSessionStream({ sessionId: id, signal }),
    );
  });

  // Single-session lookup, used by the SPA to keep the currently-open
  // session's metadata fresh without polling the full list.
  app.get("/api/sessions/:id", async (request, reply) => {
    const id = (request.params as { id: string }).id;
    try {
      const result = await clientFor(ctx, request).getSession(id);
      reply.send(result);
    } catch (err) {
      const status = err instanceof HydraRestError ? err.status : 502;
      reply.code(status).send({ error: (err as Error).message });
    }
  });

  // Older history page for the SPA's "Load earlier" control. Query values
  // pass straight through; the daemon's own 400 surfaces on bad input.
  app.get("/api/sessions/:id/history", async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const query = request.query as { beforeSeq?: string; turns?: string };
    try {
      const result = await clientFor(ctx, request).getHistoryPage(id, {
        beforeSeq: Number(query.beforeSeq),
        turns: query.turns !== undefined ? Number(query.turns) : undefined,
      });
      reply.send(result);
    } catch (err) {
      const status = err instanceof HydraRestError ? err.status : 502;
      reply.code(status).send({ error: (err as Error).message });
    }
  });

  // Files this session edited, reconstructed from history by the daemon.
  // Each path is also added to the edited-paths allowlist so the diff
  // pane can open a file the agent changed outside the session's cwd.
  app.get("/api/sessions/:id/diff", async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const query = request.query as { fold?: string };
    try {
      const files = await clientFor(ctx, request).getSessionDiff(id, {
        fold: query.fold === "true" || query.fold === "1",
      });
      for (const f of files) {
        recordEditedPath(id, f.path);
      }
      reply.send(files);
    } catch (err) {
      const status = err instanceof HydraRestError ? err.status : 502;
      reply.code(status).send({ error: (err as Error).message });
    }
  });

  app.patch("/api/sessions/:id/priority", async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const body = (request.body ?? {}) as { priority?: unknown };
    let priority: number | null;
    if (body.priority === null || body.priority === undefined) {
      priority = null;
    } else if (
      typeof body.priority === "number" &&
      Number.isInteger(body.priority) &&
      body.priority > 0
    ) {
      priority = body.priority;
    } else {
      reply.code(400).send({ error: "priority must be a positive integer, or null to clear" });
      return;
    }
    try {
      await clientFor(ctx, request).setPriority(id, priority);
      reply.code(204).send();
    } catch (err) {
      const status = err instanceof HydraRestError ? err.status : 502;
      reply.code(status).send({ error: (err as Error).message });
    }
  });

  app.patch("/api/sessions/:id/tags", async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const body = (request.body ?? {}) as { tags?: unknown };
    if (
      !Array.isArray(body.tags) ||
      !body.tags.every((t) => typeof t === "string")
    ) {
      reply.code(400).send({ error: "tags must be an array of strings" });
      return;
    }
    try {
      await clientFor(ctx, request).setTags(id, body.tags as string[]);
      reply.code(204).send();
    } catch (err) {
      const status = err instanceof HydraRestError ? err.status : 502;
      reply.code(status).send({ error: (err as Error).message });
    }
  });

  app.patch("/api/sessions/:id/read", async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const body = (request.body ?? {}) as { read?: unknown };
    if (typeof body.read !== "boolean") {
      reply.code(400).send({ error: "read must be a boolean" });
      return;
    }
    try {
      await clientFor(ctx, request).setRead(id, body.read);
      reply.code(204).send();
    } catch (err) {
      const status = err instanceof HydraRestError ? err.status : 502;
      reply.code(status).send({ error: (err as Error).message });
    }
  });

  app.patch("/api/sessions/:id/title", async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const body = (request.body ?? {}) as { title?: unknown };
    if (typeof body.title !== "string" || body.title.trim().length === 0) {
      reply.code(400).send({ error: "title must be a non-empty string" });
      return;
    }
    try {
      await clientFor(ctx, request).setTitle(id, body.title.trim());
      reply.code(204).send();
    } catch (err) {
      const status = err instanceof HydraRestError ? err.status : 502;
      reply.code(status).send({ error: (err as Error).message });
    }
  });

  app.post("/api/kill", async (request, reply) => {
    const body = (request.body ?? {}) as KillBody;
    if (!body.sessionId) {
      reply.code(400).send({ error: "sessionId required" });
      return;
    }
    try {
      await clientFor(ctx, request).killSession(body.sessionId);
      reply.code(204).send();
    } catch (err) {
      const status = err instanceof HydraRestError ? err.status : 502;
      reply.code(status).send({ error: (err as Error).message });
    }
  });

  app.post("/api/compact", async (request, reply) => {
    const body = (request.body ?? {}) as KillBody;
    if (!body.sessionId) {
      reply.code(400).send({ error: "sessionId required" });
      return;
    }
    try {
      await clientFor(ctx, request).compactSession(body.sessionId);
      reply.code(202).send({ scheduled: true });
    } catch (err) {
      const status = err instanceof HydraRestError ? err.status : 502;
      reply.code(status).send({ error: (err as Error).message });
    }
  });

  app.post("/api/sessions", async (request, reply) => {
    const body = (request.body ?? {}) as CreateSessionBody;
    // A remote create's cwd (if any) resolves against the *peer's*
    // filesystem, which this box can't validate or default — cwd is
    // only required for a local create.
    if (!body.remote && (!body.cwd || typeof body.cwd !== "string")) {
      reply.code(400).send({ error: "cwd required" });
      return;
    }
    try {
      const result = body.remote
        ? await createSessionOnRemote(ctx, request, body)
        : await createSession(ctx, request, body);
      reply.code(201).send(result);
    } catch (err) {
      log.warn(`session creation failed: ${(err as Error).message}`);
      const status = err instanceof HydraRestError ? err.status : 502;
      reply.code(status).send({ error: (err as Error).message });
    }
  });

  // Live-fetched, not cached: remotes change rarely, so this is called
  // once when the "new session" modal opens rather than polled like
  // the session list.
  app.get("/api/remotes", async (request, reply) => {
    try {
      const result = await clientFor(ctx, request).listRemotes();
      reply.send(result);
    } catch (err) {
      const status = err instanceof HydraRestError ? err.status : 502;
      reply.code(status).send({ error: (err as Error).message });
    }
  });

  // Forward the daemon's bundle download, but strip the "hydra_session_"
  // prefix from the filename so users see a short session id locally.
  // Session cookie auth carries naturally over a plain <a download> tag
  // in the SPA, so no blob/CSP dance is needed on the client side.
  app.get(
    "/api/sessions/:id/export",
    { config: { skipCsrf: true } },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        const upstream = await clientFor(ctx, request).fetchExport(id);
        const disposition = upstream.headers.get("content-disposition");
        if (disposition) {
          reply.header(
            "Content-Disposition",
            rewriteExportDisposition(disposition, id),
          );
        }
        const contentType =
          upstream.headers.get("content-type") ?? "application/json";
        reply.header("Content-Type", contentType);
        const bytes = Buffer.from(await upstream.arrayBuffer());
        reply.code(200).send(bytes);
      } catch (err) {
        const status = err instanceof HydraRestError ? err.status : 502;
        reply.code(status).send({ error: (err as Error).message });
      }
    },
  );

  // Accept a bundle the browser parsed locally; forward to the daemon
  // for the actual import work. Returns daemon's payload verbatim, with
  // 409 (BundleAlreadyImported) propagated unchanged so the SPA can
  // surface the existing local id.
  app.post("/api/sessions/import", async (request, reply) => {
    const body = (request.body ?? {}) as {
      bundle?: unknown;
      replace?: boolean;
    };
    if (body.bundle === undefined) {
      reply.code(400).send({ error: "bundle required" });
      return;
    }
    try {
      const result = await clientFor(ctx, request).importBundle(body.bundle, {
        replace: body.replace === true,
      });
      reply.code(201).send(result);
    } catch (err) {
      const status = err instanceof HydraRestError ? err.status : 502;
      reply.code(status).send({ error: (err as Error).message });
    }
  });
}

interface CreateSessionResult {
  sessionId: string;
  agentId: string | undefined;
  cwd: string;
}

// Open a transient WSS to hydra, initialize, session/new (with name in
// _meta), optionally session/prompt, close. Returns the new sessionId.
async function createSession(
  ctx: ServerContext,
  request: FastifyRequest,
  body: CreateSessionBody,
): Promise<CreateSessionResult> {
  const token = request.sessionToken ?? ctx.config.hydraToken;
  const conn = new UpstreamConnection({
    daemonWsUrl: ctx.config.hydraWsUrl,
    token,
    clientName: "hydra-acp-browser-session",
  });

  const opened = new Promise<void>((resolveOpen, rejectOpen) => {
    conn.once("open", () => resolveOpen());
    conn.once("error", (err) => rejectOpen(err));
    conn.once("close", () => rejectOpen(new Error("upstream closed")));
  });
  conn.start();
  await opened;

  const cwd = expandHome(body.cwd!);
  try {
    await runInitialize(conn);
    const newParams: Record<string, unknown> = {
      cwd,
      mcpServers: [],
    };
    // Agent selection and the session label both ride under
    // _meta["hydra-acp"] per the ACP Extensibility convention — the spec
    // NewSessionRequest only defines cwd + mcpServers, so nothing
    // hydra-specific goes at the top level.
    const hydraMeta: Record<string, unknown> = {};
    if (body.agentId) {
      hydraMeta.agentId = body.agentId;
    }
    if (body.name) {
      hydraMeta.title = body.name;
    }
    if (Object.keys(hydraMeta).length > 0) {
      newParams._meta = { "hydra-acp": hydraMeta };
    }
    const newResult = (await conn.request("session/new", newParams)) as {
      sessionId: string;
      _meta?: Record<string, unknown>;
    };
    if (body.prompt && body.prompt.trim().length > 0) {
      await conn.request("session/prompt", {
        sessionId: newResult.sessionId,
        prompt: [{ type: "text", text: body.prompt }],
      });
    }
    return {
      sessionId: newResult.sessionId,
      agentId: body.agentId,
      cwd,
    };
  } finally {
    conn.stop();
  }
}

// Creates directly on the federated peer named `body.remote` instead
// of locally. Unlike createSession, this goes over REST
// (HydraRestClient.createSession → daemon's POST /v1/sessions with
// `remote` set — see cli's session-forward.ts createOnRemote) rather
// than a transient WS session/new: there's no live agent process on
// *this* daemon to attach to, the session exists entirely on the peer.
// An optional initial prompt can't ride the same call the way it does
// for a local create, so it's sent as a separate session/attach +
// session/prompt afterward instead — the daemon's WS forwarding (see
// cli's acp-forward.ts) already handles a foreign ("name:localId")
// sessionId transparently, so this needs no daemon-side awareness that
// the target is remote at all.
async function createSessionOnRemote(
  ctx: ServerContext,
  request: FastifyRequest,
  body: CreateSessionBody,
): Promise<CreateSessionResult> {
  const created = await clientFor(ctx, request).createSession({
    cwd: body.cwd ? expandHome(body.cwd) : undefined,
    agentId: body.agentId,
    remote: body.remote,
  });

  if (body.prompt && body.prompt.trim().length > 0) {
    const token = request.sessionToken ?? ctx.config.hydraToken;
    const conn = new UpstreamConnection({
      daemonWsUrl: ctx.config.hydraWsUrl,
      token,
      clientName: "hydra-acp-browser-session",
    });
    const opened = new Promise<void>((resolveOpen, rejectOpen) => {
      conn.once("open", () => resolveOpen());
      conn.once("error", (err) => rejectOpen(err));
      conn.once("close", () => rejectOpen(new Error("upstream closed")));
    });
    conn.start();
    try {
      await opened;
      await runInitialize(conn);
      await conn.request("session/attach", { sessionId: created.sessionId });
      await conn.request("session/prompt", {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: body.prompt }],
      });
    } finally {
      conn.stop();
    }
  }

  return {
    sessionId: created.sessionId,
    agentId: body.agentId,
    cwd: created.cwd,
  };
}
