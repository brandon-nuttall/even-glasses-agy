import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { AcpRpcError, AgyAcpClient, resolveAgyBinary, type AcpClientOptions } from "../acp/client.js";
import type { AcpSessionInfo } from "../acp/types.js";
import {
  REAL_PROVIDER,
  resolveWireProvider,
  type Emit,
  type EvenProvider,
  type HistoryItem,
  type PromptResult,
  type ProviderDecision,
  type ProviderInfo,
  type SessionState,
  type SessionSummary,
  type StatusResult,
  type WireProvider,
} from "./events.js";
import { AgySession } from "./session.js";
import { readCachedConversations, readLocalTranscriptHistory } from "./transcripts.js";

const execFileAsync = promisify(execFile);

export interface AgyProviderConfig extends AcpClientOptions {
  /** Default workspace directory for new sessions. */
  cwd?: string;
  /** List sessions from all cwds instead of scoping to `cwd`. */
  allCwds?: boolean;
  /** Wire provider name sent to the Even App ("claude" by default). */
  wireProvider?: WireProvider | string;
  /** Optional custom ACP client (primarily for testing). */
  client?: AgyAcpClient;
  /** Optional permission / question timeouts. */
  permissionTimeoutMs?: number;
  questionTimeoutMs?: number;
  /** Optional override for ~/.gemini directory (primarily for testing). */
  geminiDir?: string;
}

export function createAgyProvider(
  emit: Emit,
  config: AgyProviderConfig = {},
): EvenProvider {
  const wireProvider = resolveWireProvider(config.wireProvider);
  const client = config.client ?? new AgyAcpClient(config);
  const sessions = new Map<string, AgySession>();
  const knownSessionInfo = new Map<string, AcpSessionInfo>();

  client.onSessionUpdate((notif) => {
    const session = sessions.get(notif.sessionId);
    session?.handleUpdate(notif.update);
  });

  client.setPermissionHandler(async (req) => {
    const session = sessions.get(req.sessionId);
    if (!session) {
      return { outcome: { outcome: "cancelled" } };
    }
    return session.handlePermissionRequest(req);
  });

  client.setElicitationHandler(async (req) => {
    const session = req.sessionId ? sessions.get(req.sessionId) : undefined;
    if (!session) {
      return { action: "decline" };
    }
    return session.handleElicitationRequest(req);
  });

  function makeSession(): AgySession {
    return new AgySession(client, emit, {
      wireProvider,
      permissionTimeoutMs: config.permissionTimeoutMs,
      questionTimeoutMs: config.questionTimeoutMs,
      onTitleChange: (sid, title) => {
        const existing = knownSessionInfo.get(sid);
        if (existing) existing.title = title;
      },
    });
  }

  async function listSessions(limit: number, cwd?: string): Promise<SessionSummary[]> {
    const scope = config.allCwds ? undefined : (cwd ?? config.cwd);
    const out: SessionSummary[] = [];
    const seen = new Set<string>();

    try {
      const res = await client.listSessions(scope ? { cwd: scope } : {});
      for (const s of res.sessions ?? []) {
        knownSessionInfo.set(s.sessionId, s);
        seen.add(s.sessionId);
        const live = sessions.get(s.sessionId);
        out.push({
          id: s.sessionId,
          title: (live?.title || s.title || s.cwd.split(/[\\/]/).pop() || s.sessionId.slice(0, 8)).slice(0, 64),
          timestamp: live?.updatedAt || s.updatedAt || new Date().toISOString(),
          cwd: s.cwd || live?.cwd || "",
          provider: wireProvider,
          status: live ? live.status : "idle",
        });
      }
    } catch (err) {
      if (!(err instanceof AcpRpcError && err.isAuthRequired)) {
        // Non-fatal: merge live + local fallback below
      }
    }

    // Overlay any live in-memory sessions not returned by session/list yet
    for (const [id, live] of sessions) {
      if (seen.has(id)) continue;
      if (scope && live.cwd !== scope) continue;
      seen.add(id);
      out.unshift({
        id,
        title: (live.title || live.cwd.split(/[\\/]/).pop() || id.slice(0, 8)).slice(0, 64),
        timestamp: live.updatedAt,
        cwd: live.cwd,
        provider: wireProvider,
        status: live.status,
      });
    }

    // Merge local CLI cache fallback if still under limit
    if (out.length < limit) {
      for (const cached of readCachedConversations(scope, config.geminiDir)) {
        if (seen.has(cached.id)) continue;
        seen.add(cached.id);
        out.push({ ...cached, provider: wireProvider, status: "idle" });
      }
    }

    out.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
    return out.slice(0, limit);
  }

  async function getSessionStatus(sessionId: string): Promise<SessionState> {
    return sessions.get(sessionId)?.status ?? "idle";
  }

  async function getInfo(): Promise<ProviderInfo> {
    let version = "Unknown";
    if (!client.isRemoteSocket) {
      const bin = resolveAgyBinary(config.bin);
      try {
        const { stdout } = await execFileAsync(bin, ["--version"], { timeout: 3000 });
        if (stdout.trim()) version = stdout.trim();
      } catch {
        // ignore
      }
    }

    let account: Record<string, string> = {};
    let model = "Default";

    try {
      const init = await client.ensureConnected();
      if (version === "Unknown" && init.agentInfo?.version) {
        version = init.agentInfo.version;
      }
      account = { agent: REAL_PROVIDER, status: "connected" };
      for (const live of sessions.values()) {
        if (live.currentModelDisplay) model = live.currentModelDisplay;
        if (live.tierName) account.tier = live.tierName;
      }
    } catch (err) {
      if (err instanceof AcpRpcError && err.isAuthRequired) {
        account = { agent: REAL_PROVIDER, status: "auth_required" };
      } else {
        account = { agent: REAL_PROVIDER, status: "disconnected" };
      }
    }

    return {
      account,
      model,
      version,
      provider: wireProvider,
    };
  }

  async function getHistory(sessionId: string, limit: number): Promise<HistoryItem[]> {
    const maxItems = Math.min(limit, 10);
    const live = sessions.get(sessionId);
    if (live && live.history.length > 0) {
      return live.history.slice(-maxItems);
    }

    const fromDisk = readLocalTranscriptHistory(sessionId, maxItems, config.geminiDir);
    if (fromDisk.length > 0) {
      return fromDisk;
    }

    const loader = live ?? makeSession();
    if (!live) sessions.set(sessionId, loader);
    const info = knownSessionInfo.get(sessionId);
    try {
      const replayed = await loader.loadHistory(sessionId, info?.cwd ?? config.cwd);
      return replayed.slice(-maxItems);
    } catch {
      return [];
    }
  }

  async function prompt(
    sessionId: string | undefined,
    text: string,
    cwd?: string,
  ): Promise<PromptResult> {
    let session = sessionId ? sessions.get(sessionId) : undefined;

    if (!session) {
      session = makeSession();
      if (sessionId) {
        const knownCwd = knownSessionInfo.get(sessionId)?.cwd ?? cwd ?? config.cwd;
        sessions.set(sessionId, session);
        try {
          await session.resumeOrLoad(sessionId, knownCwd);
        } catch (err) {
          sessions.delete(sessionId);
          if (err instanceof AcpRpcError && /not found/i.test(err.message)) {
            throw Object.assign(new Error(`Antigravity session not found: ${sessionId}`), {
              statusCode: 404,
            });
          }
          throw err;
        }
      } else {
        const newId = await session.startNew(cwd ?? config.cwd);
        sessions.set(newId, session);
      }
    }

    if (session.awaitingQuestion) {
      session.respondQuestion(text);
    } else {
      void session.run(text).catch((err) => {
        console.error(`[agy-provider] run failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }

    return {
      sessionId: session.sessionId ?? "",
      provider: wireProvider,
    };
  }

  function respondPermission(sessionId: string, decision: ProviderDecision): boolean {
    return sessions.get(sessionId)?.respondPermission(decision) ?? false;
  }

  function respondQuestion(sessionId: string, answer: string): boolean {
    return sessions.get(sessionId)?.respondQuestion(answer) ?? false;
  }

  function interrupt(sessionId: string): void {
    sessions.get(sessionId)?.interrupt();
  }

  function getStatus(sessionId: string): StatusResult | null {
    const session = sessions.get(sessionId);
    if (!session) return null;
    return { state: session.status, provider: wireProvider };
  }

  function close(): void {
    for (const s of sessions.values()) {
      s.interrupt();
    }
    client.stop();
  }

  return {
    listSessions,
    getSessionStatus,
    getInfo,
    getHistory,
    prompt,
    respondPermission,
    respondQuestion,
    interrupt,
    getStatus,
    close,
  };
}
