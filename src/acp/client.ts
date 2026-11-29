import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { connect as connectNet } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { LfLineSplitter } from "./framing.js";
import type {
  CancelNotification,
  CloseSessionRequest,
  CreateElicitationRequest,
  CreateElicitationResponse,
  InitializeRequest,
  InitializeResponse,
  JsonRpcId,
  JsonRpcResponse,
  ListSessionsRequest,
  ListSessionsResponse,
  LoadSessionRequest,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  ResumeSessionRequest,
  SessionUpdateNotification,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SetSessionModeRequest,
} from "./types.js";

export class AcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "AcpRpcError";
    this.code = code;
    this.data = data;
  }

  get isAuthRequired(): boolean {
    return this.code === -32000 || /authentication required/i.test(this.message);
  }
}

export interface AcpClientOptions {
  bin?: string;
  cwd?: string;
  sandbox?: boolean;
  dangerouslySkipPermissions?: boolean;
  agent?: string;
  addDirs?: string[];
  processPerSession?: boolean;
  disableTelemetry?: boolean;
  logFile?: string;
  requestTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  onStderr?: (line: string) => void;
  /** Unix socket exposing an authenticated `agy acp` process on the host. */
  socketPath?: string;
  /** Optional dependency injection for tests. */
  spawnTransport?: () => AcpTransport;
}

export interface AcpTransport {
  stdin: Writable;
  stdout: Readable;
  stderr?: Readable | null;
  kill: () => void;
  onExit: (cb: (code: number | null, signal: NodeJS.Signals | null) => void) => void;
}

export type SessionUpdateHandler = (notification: SessionUpdateNotification) => void;
export type PermissionHandler = (req: RequestPermissionRequest) => Promise<RequestPermissionResponse>;
export type ElicitationHandler = (req: CreateElicitationRequest) => Promise<CreateElicitationResponse>;

function readPackageVersion(): string {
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

const DEFAULT_CLIENT_INFO = {
  name: "even-terminal-agy",
  version: readPackageVersion(),
};

/**
 * Resolve the `agy` CLI binary path across PATH and standard install locations.
 */
export function resolveAgyBinary(explicit?: string): string {
  const candidates = [
    explicit,
    process.env.AGY_BIN,
    join(homedir(), ".local", "bin", "agy"),
    "/usr/local/bin/agy",
  ].filter((v): v is string => Boolean(v && v.trim()));

  for (const candidate of candidates) {
    if (candidate.includes("/") || candidate.includes("\\")) {
      if (existsSync(candidate)) return candidate;
    } else {
      return candidate;
    }
  }

  const whichCmd = process.platform === "win32" ? "where" : "which";
  const res = spawnSync(whichCmd, ["agy"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const found = res.stdout?.split(/\r?\n/)[0]?.trim();
  if (res.status === 0 && found) return found;

  return explicit || process.env.AGY_BIN || join(homedir(), ".local", "bin", "agy");
}

export function buildAgyAcpArgs(opts: AcpClientOptions): string[] {
  const args = ["acp"];
  if (opts.sandbox) args.push("--sandbox");
  if (opts.dangerouslySkipPermissions) args.push("--dangerously-skip-permissions");
  if (opts.agent) args.push("--agent", opts.agent);
  for (const dir of opts.addDirs ?? []) {
    if (dir) args.push("--add-dir", dir);
  }
  if (opts.processPerSession) args.push("--process-per-session");
  if (opts.disableTelemetry !== false) args.push("--disable-telemetry");
  if (opts.logFile) args.push("--log-file", opts.logFile);
  return args;
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout | null;
}

export class AgyAcpClient {
  private readonly opts: AcpClientOptions;
  private transport: AcpTransport | null = null;
  private connectPromise: Promise<InitializeResponse> | null = null;
  private initInfo: InitializeResponse | null = null;
  private nextId = 1;
  private pending = new Map<JsonRpcId, PendingRpc>();
  private updateHandlers = new Set<SessionUpdateHandler>();
  private permissionHandler: PermissionHandler | null = null;
  private elicitationHandler: ElicitationHandler | null = null;
  private splitter = new LfLineSplitter();
  private stderrSplitter = new LfLineSplitter();
  private closed = false;

  constructor(opts: AcpClientOptions = {}) {
    this.opts = opts;
  }

  get initialized(): InitializeResponse | null {
    return this.initInfo;
  }

  get isConnected(): boolean {
    return this.transport !== null && this.initInfo !== null;
  }

  get isRemoteSocket(): boolean {
    return Boolean(this.opts.socketPath ?? process.env.AGY_ACP_SOCKET);
  }

  onSessionUpdate(handler: SessionUpdateHandler): () => void {
    this.updateHandlers.add(handler);
    return () => this.updateHandlers.delete(handler);
  }

  setPermissionHandler(handler: PermissionHandler): void {
    this.permissionHandler = handler;
  }

  setElicitationHandler(handler: ElicitationHandler): void {
    this.elicitationHandler = handler;
  }

  async ensureConnected(): Promise<InitializeResponse> {
    if (this.closed) {
      this.closed = false;
    }
    if (this.transport && this.initInfo) {
      return this.initInfo;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }
    this.connectPromise = this.connectInternal().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private async connectInternal(): Promise<InitializeResponse> {
    const transport = this.opts.spawnTransport ? this.opts.spawnTransport() : this.spawnDefault();
    this.transport = transport;
    this.splitter.reset();
    this.stderrSplitter.reset();

    transport.stdout.on("data", (chunk: Buffer | string) => {
      for (const line of this.splitter.push(chunk)) {
        this.handleLine(line);
      }
    });

    transport.stderr?.on("data", (chunk: Buffer | string) => {
      for (const line of this.stderrSplitter.push(chunk)) {
        this.opts.onStderr?.(line);
      }
    });

    transport.onExit((code, signal) => {
      for (const line of this.splitter.flush()) {
        this.handleLine(line);
      }
      for (const line of this.stderrSplitter.flush()) {
        this.opts.onStderr?.(line);
      }
      if (this.transport === transport) {
        this.transport = null;
        this.initInfo = null;
      }
      const reason = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
      this.rejectAllPending(new Error(`agy acp process exited (${reason})`));
    });

    const req: InitializeRequest = {
      protocolVersion: 1,
      clientInfo: DEFAULT_CLIENT_INFO,
      clientCapabilities: {
        elicitation: { form: {}, url: {} },
      },
    };
    try {
      const res = await this.rawRequest<InitializeResponse>("initialize", req);
      this.initInfo = res;
      return res;
    } catch (err) {
      if (this.transport === transport) {
        this.transport = null;
        this.initInfo = null;
      }
      transport.kill();
      throw err;
    }
  }

  private spawnDefault(): AcpTransport {
    const socketPath = this.opts.socketPath ?? process.env.AGY_ACP_SOCKET;
    if (socketPath) {
      const socket = connectNet(socketPath);
      let exitCallback: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
      let exited = false;
      let lastError: Error | null = null;
      socket.on("error", (error) => {
        lastError = error;
        this.opts.onStderr?.(`agy socket error (${socketPath}): ${error.message}`);
      });
      socket.on("close", () => {
        if (!exited) {
          exited = true;
          if (lastError) {
            this.rejectAllPending(
              new Error(`agy acp socket error (${socketPath}): ${lastError.message}`),
            );
          }
          exitCallback?.(null, null);
        }
      });
      return {
        stdin: socket,
        stdout: socket,
        kill: () => socket.destroy(),
        onExit: (cb) => {
          exitCallback = cb;
          if (exited) cb(null, null);
        },
      };
    }
    const bin = resolveAgyBinary(this.opts.bin);
    const args = buildAgyAcpArgs(this.opts);
    const child: ChildProcessWithoutNullStreams = spawn(bin, args, {
      cwd: this.opts.cwd || process.cwd(),
      env: { ...process.env, ...this.opts.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    return {
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      kill: () => {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      },
      onExit: (cb) => {
        child.on("error", (err) => {
          this.opts.onStderr?.(`spawn error: ${err.message}`);
          cb(null, null);
        });
        child.on("exit", (code, signal) => cb(code, signal));
      },
    };
  }

  async initialize(): Promise<InitializeResponse> {
    return this.ensureConnected();
  }

  async listSessions(params: ListSessionsRequest = {}): Promise<ListSessionsResponse> {
    await this.ensureConnected();
    return this.rawRequest<ListSessionsResponse>("session/list", params);
  }

  async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    await this.ensureConnected();
    return this.rawRequest<NewSessionResponse>("session/new", params);
  }

  async loadSession(params: LoadSessionRequest): Promise<NewSessionResponse> {
    await this.ensureConnected();
    return this.rawRequest<NewSessionResponse>("session/load", params);
  }

  async resumeSession(params: ResumeSessionRequest): Promise<NewSessionResponse> {
    await this.ensureConnected();
    return this.rawRequest<NewSessionResponse>("session/resume", {
      mcpServers: [],
      ...params,
    });
  }

  async closeSession(params: CloseSessionRequest): Promise<void> {
    if (!this.transport) return;
    await this.rawRequest<unknown>("session/close", params).catch(() => {});
  }

  /**
   * Run a prompt turn. Uses no hard timeout by default because coding turns can
   * run for minutes while awaiting tools or user permission responses.
   */
  async prompt(params: PromptRequest): Promise<PromptResponse> {
    await this.ensureConnected();
    return this.rawRequest<PromptResponse>("session/prompt", params, 0);
  }

  async cancel(params: CancelNotification): Promise<void> {
    if (!this.transport) return;
    this.writeJson({
      jsonrpc: "2.0",
      method: "session/cancel",
      params,
    });
  }

  async setConfigOption(
    params: SetSessionConfigOptionRequest,
  ): Promise<SetSessionConfigOptionResponse> {
    await this.ensureConnected();
    return this.rawRequest<SetSessionConfigOptionResponse>("session/set_config_option", params);
  }

  async setMode(params: SetSessionModeRequest): Promise<void> {
    await this.ensureConnected();
    await this.rawRequest<unknown>("session/set_mode", params);
  }

  stop(): void {
    this.closed = true;
    const t = this.transport;
    this.transport = null;
    this.initInfo = null;
    this.rejectAllPending(new Error("ACP client stopped"));
    t?.kill();
  }

  private rawRequest<T>(
    method: string,
    params?: unknown,
    timeoutMs = this.opts.requestTimeoutMs ?? 30_000,
  ): Promise<T> {
    const transport = this.transport;
    if (!transport) {
      return Promise.reject(new Error(`Cannot send ${method}: ACP transport is not connected`));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new Error(`ACP request ${method} timed out after ${timeoutMs}ms`));
          }, timeoutMs)
        : null;

      this.pending.set(id, {
        method,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      this.writeJson({
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      });
    });
  }

  private writeJson(payload: unknown): void {
    const transport = this.transport;
    if (!transport || transport.stdin.destroyed) return;
    transport.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.opts.onStderr?.(`invalid JSON line from agy acp: ${line.slice(0, 200)}`);
      return;
    }

    // Response to an outbound request
    if ("id" in msg && msg.id !== undefined && !("method" in msg)) {
      const res = msg as unknown as JsonRpcResponse;
      if (res.id === null) return;
      const entry = this.pending.get(res.id);
      if (!entry) return;
      this.pending.delete(res.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (res.error) {
        entry.reject(new AcpRpcError(res.error.code, res.error.message, res.error.data));
      } else {
        entry.resolve(res.result);
      }
      return;
    }

    const method = typeof msg.method === "string" ? msg.method : "";
    if (!method) return;

    // Inbound request from agent (has id + method)
    if ("id" in msg && msg.id !== undefined && msg.id !== null) {
      void this.handleInboundRequest(msg.id as JsonRpcId, method, msg.params);
      return;
    }

    // Inbound notification from agent
    if (method === "session/update" && msg.params && typeof msg.params === "object") {
      const notif = msg.params as SessionUpdateNotification;
      for (const handler of this.updateHandlers) {
        try {
          handler(notif);
        } catch (err) {
          this.opts.onStderr?.(
            `session/update handler error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  }

  private async handleInboundRequest(
    id: JsonRpcId,
    method: string,
    params: unknown,
  ): Promise<void> {
    try {
      if (method === "session/request_permission") {
        if (!this.permissionHandler) {
          this.sendRpcResponse(id, { outcome: { outcome: "cancelled" } });
          return;
        }
        const result = await this.permissionHandler(params as RequestPermissionRequest);
        this.sendRpcResponse(id, result);
        return;
      }

      if (method === "elicitation/create") {
        if (!this.elicitationHandler) {
          this.sendRpcResponse(id, { action: "decline" });
          return;
        }
        const result = await this.elicitationHandler(params as CreateElicitationRequest);
        this.sendRpcResponse(id, result);
        return;
      }

      this.writeJson({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      this.writeJson({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }

  private sendRpcResponse(id: JsonRpcId, result: unknown): void {
    this.writeJson({ jsonrpc: "2.0", id, result });
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }
}
