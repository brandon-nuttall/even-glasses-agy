import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { EvenProvider, ProviderDecision } from "../even/events.js";
import { createAgyProvider, type AgyProviderConfig } from "../even/provider.js";
import { createMessageBus, type MessageBus } from "./bus.js";

function readDefaultPackageVersion(): string {
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "../../package.json");
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // fallback below
  }
  return "0.1.0";
}

const DEFAULT_PACKAGE_VERSION = readDefaultPackageVersion();

export const INFO_AUTH_ERROR = {
  error: { code: "auth_failed", message: "Unauthorized" },
} as const;

export interface BridgeServerOptions extends AgyProviderConfig {
  port?: number;
  host?: string;
  token?: string;
  exposeType?: string;
  allowCors?: boolean;
  logRequests?: boolean;
  packageVersion?: string;
  /** Optional custom provider factory (used in tests). */
  providerFactory?: (emit: MessageBus["emit"]) => EvenProvider;
}

export interface BridgeServerHandle {
  port: number;
  host: string;
  token: string;
  provider: EvenProvider;
  bus: MessageBus;
  close: () => Promise<void>;
}

export function redactTokenInUrl(rawUrl: string): string {
  return rawUrl.replace(/([?&]token=)[^&]*/gi, "$1***");
}

function sendJson(res: ServerResponse, status: number, body: unknown, allowCors = true): void {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (allowCors) {
    headers["Access-Control-Allow-Origin"] = "*";
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

function readJsonBody(req: IncomingMessage, maxBytes = 10 * 1024 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer | string) => {
      if (tooLarge) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (tooLarge) {
        return reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
      }
      if (chunks.length === 0) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return resolve(parsed as Record<string, unknown>);
        }
        resolve({});
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

function decodePathParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw Object.assign(new Error("Invalid URL encoding in path parameter"), { statusCode: 400 });
  }
}

function tokensEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function isAuthorized(url: URL, req: IncomingMessage, expectedToken: string): boolean {
  const authHeader = req.headers.authorization;
  const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
  const queryToken = url.searchParams.get("token");
  const candidate = bearer ?? queryToken;
  if (candidate === null) return false;
  return tokensEqual(candidate, expectedToken);
}

export async function startServer(opts: BridgeServerOptions = {}): Promise<BridgeServerHandle> {
  const port = opts.port ?? Number(process.env.PORT ?? 3456);
  const host = opts.host ?? "127.0.0.1";
  const token = opts.token ?? process.env.BRIDGE_TOKEN ?? randomBytes(16).toString("hex");
  const allowCors = opts.allowCors ?? true;
  const logRequests = opts.logRequests ?? true;
  const packageVersion = opts.packageVersion ?? DEFAULT_PACKAGE_VERSION;
  const exposeType = opts.exposeType ?? "off";

  const bus = createMessageBus();
  const provider = opts.providerFactory
    ? opts.providerFactory(bus.emit)
    : createAgyProvider(bus.emit, opts);

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    const startedAt = process.hrtime.bigint();
    if (logRequests) {
      const ip = req.socket.remoteAddress?.replace("::ffff:", "") ?? "?";
      res.on("finish", () => {
        const ms = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
        const safeUrl = redactTokenInUrl(req.url ?? "/");
        console.log(`[${ip}] ${res.statusCode} ${req.method} ${safeUrl} ${ms.toFixed(1)}ms`);
      });
    }

    void handleRequest(req, res, {
      provider,
      bus,
      token,
      allowCors,
      packageVersion,
      exposeType,
      defaultCwd: opts.cwd,
    }).catch((err) => {
      const statusCode =
        typeof (err as { statusCode?: unknown })?.statusCode === "number"
          ? (err as { statusCode: number }).statusCode
          : 500;
      sendJson(
        res,
        statusCode,
        { error: err instanceof Error ? err.message : String(err) },
        allowCors,
      );
    });
  };

  const primaryServer = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    primaryServer.once("error", reject);
    primaryServer.listen(port, host, () => {
      primaryServer.off("error", reject);
      resolve();
    });
  });

  const addr = primaryServer.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;

  let loopbackServer: Server | null = null;
  if (host !== "127.0.0.1" && host !== "0.0.0.0" && host !== "::" && host !== "::1") {
    loopbackServer = createServer(handler);
    try {
      await new Promise<void>((resolve, reject) => {
        loopbackServer!.once("error", reject);
        loopbackServer!.listen(actualPort, "127.0.0.1", () => {
          loopbackServer!.off("error", reject);
          resolve();
        });
      });
    } catch {
      loopbackServer = null;
    }
  }

  return {
    port: actualPort,
    host,
    token,
    provider,
    bus,
    close: async () => {
      bus.closeAllClients();
      provider.close?.();
      await Promise.all([
        new Promise<void>((resolve) => primaryServer.close(() => resolve())),
        loopbackServer
          ? new Promise<void>((resolve) => loopbackServer!.close(() => resolve()))
          : Promise.resolve(),
      ]);
    },
  };
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: {
    provider: EvenProvider;
    bus: MessageBus;
    token: string;
    allowCors: boolean;
    packageVersion: string;
    exposeType: string;
    defaultCwd?: string;
  },
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const { pathname } = url;

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      ...(ctx.allowCors
        ? {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
            "Access-Control-Allow-Headers": "Authorization,Content-Type",
          }
        : {}),
    });
    res.end();
    return;
  }

  if (pathname === "/health" && req.method === "GET") {
    sendJson(res, 200, { ok: true, backend: "agy" }, ctx.allowCors);
    return;
  }

  if (!pathname.startsWith("/api/")) {
    sendJson(res, 404, { error: "Not found" }, ctx.allowCors);
    return;
  }

  if (!isAuthorized(url, req, ctx.token)) {
    sendJson(res, 401, INFO_AUTH_ERROR, ctx.allowCors);
    return;
  }

  // ── SSE stream ───────────────────────────────────────────────────────────
  if (pathname === "/api/events" && req.method === "GET") {
    const sessionId = url.searchParams.get("sessionId");
    if (!sessionId) {
      sendJson(res, 400, { error: "Missing 'sessionId' query parameter" }, ctx.allowCors);
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      ...(ctx.allowCors ? { "Access-Control-Allow-Origin": "*" } : {}),
    });
    res.write(":ok\n\n");

    const needReplay = url.searchParams.get("needReplay") === "true";
    const remove = ctx.bus.addClient(sessionId, res, needReplay);

    const heartbeat = setInterval(() => {
      try {
        res.write(":heartbeat\n\n");
      } catch {
        clearInterval(heartbeat);
        remove();
      }
    }, 15_000);
    heartbeat.unref();

    req.on("close", () => {
      clearInterval(heartbeat);
      remove();
    });
    return;
  }

  const body = req.method === "POST" ? await readJsonBody(req) : {};

  // ── GET /api/sessions ────────────────────────────────────────────────────
  if (pathname === "/api/sessions" && req.method === "GET") {
    const limit = Number(url.searchParams.get("limit")) || 10;
    const cwd = url.searchParams.get("cwd") || undefined;
    try {
      const sessions = await ctx.provider.listSessions(limit, cwd);
      await Promise.all(
        sessions.slice(0, 10).map(async (s, i) => {
          if (s.status) return;
          sessions[i].status = await ctx.provider.getSessionStatus(s.id);
        }),
      );
      sendJson(res, 200, { sessions }, ctx.allowCors);
    } catch (err) {
      sendJson(
        res,
        200,
        { sessions: [], error: err instanceof Error ? err.message : String(err) },
        ctx.allowCors,
      );
    }
    return;
  }

  // ── GET /api/sessions/:id/history ────────────────────────────────────────
  const historyMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/history$/);
  if (historyMatch && req.method === "GET") {
    const id = decodePathParam(historyMatch[1]);
    const limit = Math.min(parseInt(url.searchParams.get("limit") ?? "10", 10) || 10, 10);
    try {
      const history = await ctx.provider.getHistory(id, limit);
      sendJson(res, 200, { history }, ctx.allowCors);
    } catch (err) {
      sendJson(
        res,
        200,
        { history: [], error: err instanceof Error ? err.message : String(err) },
        ctx.allowCors,
      );
    }
    return;
  }

  // ── GET /api/info ────────────────────────────────────────────────────────
  if (pathname === "/api/info" && req.method === "GET") {
    try {
      const info = await ctx.provider.getInfo();
      sendJson(res, 200, { ...info, extra: { expose: ctx.exposeType, backend: "agy" } }, ctx.allowCors);
    } catch (err) {
      sendJson(
        res,
        500,
        {
          error: {
            code: "info_failed",
            message: err instanceof Error ? err.message : String(err),
          },
        },
        ctx.allowCors,
      );
    }
    return;
  }

  // ── GET /api/update-check ────────────────────────────────────────────────
  if (pathname === "/api/update-check" && req.method === "GET") {
    sendJson(
      res,
      200,
      {
        packageName: "even-terminal-agy",
        currentVersion: ctx.packageVersion,
        newestVersion: null,
        updateAvailable: false,
        checkedAt: new Date().toISOString(),
      },
      ctx.allowCors,
    );
    return;
  }

  // ── POST /api/prompt ─────────────────────────────────────────────────────
  if (pathname === "/api/prompt" && req.method === "POST") {
    const text = body.text;
    const sessionId = typeof body.sessionId === "string" ? body.sessionId : undefined;
    const cwd = typeof body.cwd === "string" ? body.cwd : undefined;
    if (!text || typeof text !== "string") {
      sendJson(res, 400, { error: "Missing 'text' field" }, ctx.allowCors);
      return;
    }
    const effectiveCwd = sessionId ? undefined : (cwd ?? ctx.defaultCwd);
    const result = await ctx.provider.prompt(sessionId, text, effectiveCwd);
    sendJson(
      res,
      202,
      { ok: true, sessionId: result.sessionId, provider: result.provider },
      ctx.allowCors,
    );
    return;
  }

  // ── POST /api/permission-response ────────────────────────────────────────
  if (pathname === "/api/permission-response" && req.method === "POST") {
    const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
    const decision = (typeof body.decision === "string" ? body.decision : "deny") as ProviderDecision;
    if (!sessionId) {
      sendJson(res, 400, { error: "Missing 'sessionId'" }, ctx.allowCors);
      return;
    }
    if (!ctx.provider.getStatus(sessionId)) {
      sendJson(res, 404, { error: "Session not found" }, ctx.allowCors);
      return;
    }
    const accepted = ctx.provider.respondPermission(sessionId, decision);
    if (accepted === false) {
      sendJson(
        res,
        400,
        { error: "Permission decision was not offered or no permission request is pending" },
        ctx.allowCors,
      );
      return;
    }
    sendJson(res, 200, { ok: true }, ctx.allowCors);
    return;
  }

  // ── POST /api/question-response ──────────────────────────────────────────
  if (pathname === "/api/question-response" && req.method === "POST") {
    const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
    const answer = typeof body.answer === "string" ? body.answer : "skip";
    if (!sessionId) {
      sendJson(res, 400, { error: "Missing 'sessionId'" }, ctx.allowCors);
      return;
    }
    if (!ctx.provider.getStatus(sessionId)) {
      sendJson(res, 404, { error: "Session not found" }, ctx.allowCors);
      return;
    }
    ctx.provider.respondQuestion(sessionId, answer || "skip");
    sendJson(res, 200, { ok: true }, ctx.allowCors);
    return;
  }

  // ── POST /api/interrupt ──────────────────────────────────────────────────
  if (pathname === "/api/interrupt" && req.method === "POST") {
    const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
    if (!sessionId) {
      sendJson(res, 400, { error: "Missing 'sessionId'" }, ctx.allowCors);
      return;
    }
    if (!ctx.provider.getStatus(sessionId)) {
      sendJson(res, 404, { error: "Session not found" }, ctx.allowCors);
      return;
    }
    ctx.provider.interrupt(sessionId);
    sendJson(res, 200, { ok: true }, ctx.allowCors);
    return;
  }

  // ── GET /api/status ──────────────────────────────────────────────────────
  if (pathname === "/api/status" && req.method === "GET") {
    const sessionId = url.searchParams.get("sessionId");
    if (!sessionId) {
      sendJson(res, 400, { error: "Missing 'sessionId'" }, ctx.allowCors);
      return;
    }
    const status = ctx.provider.getStatus(sessionId);
    if (!status) {
      sendJson(res, 404, { error: "Session not found" }, ctx.allowCors);
      return;
    }
    sendJson(
      res,
      200,
      { state: status.state, sessionId, provider: status.provider },
      ctx.allowCors,
    );
    return;
  }

  // ── GET /api/messages ────────────────────────────────────────────────────
  if (pathname === "/api/messages" && req.method === "GET") {
    const sessionId = url.searchParams.get("sessionId");
    if (!sessionId) {
      sendJson(res, 400, { error: "Missing 'sessionId'" }, ctx.allowCors);
      return;
    }
    const after = parseInt(url.searchParams.get("after") ?? "0", 10) || 0;
    const status = ctx.provider.getStatus(sessionId);
    sendJson(
      res,
      200,
      {
        messages: ctx.bus.getMessages(sessionId, after),
        state: status?.state ?? "idle",
        sessionId,
        provider: status?.provider ?? "claude",
      },
      ctx.allowCors,
    );
    return;
  }

  // ── Compatibility / diagnostics endpoints ────────────────────────────────
  if (pathname === "/api/metrics" && req.method === "GET") {
    sendJson(res, 200, { codex: { subscribedSessions: [] }, sseClients: ctx.bus.clientCount() }, ctx.allowCors);
    return;
  }

  if (pathname === "/api/codex/ensure-app-server" && req.method === "POST") {
    sendJson(res, 200, { started: false }, ctx.allowCors);
    return;
  }

  const debugThreadMatch = pathname.match(/^\/api\/debug\/thread\/([^/]+)$/);
  if (debugThreadMatch && req.method === "GET") {
    const id = decodePathParam(debugThreadMatch[1]);
    const history = await ctx.provider.getHistory(id, 50);
    sendJson(res, 200, { sessionId: id, messages: history }, ctx.allowCors);
    return;
  }

  const debugStatusMatch = pathname.match(/^\/api\/debug\/status\/([^/]+)$/);
  if (debugStatusMatch && req.method === "GET") {
    const id = decodePathParam(debugStatusMatch[1]);
    const status = await ctx.provider.getSessionStatus(id);
    sendJson(res, 200, { sessionId: id, provider: "agy", status }, ctx.allowCors);
    return;
  }

  sendJson(res, 404, { error: "Not found" }, ctx.allowCors);
}
