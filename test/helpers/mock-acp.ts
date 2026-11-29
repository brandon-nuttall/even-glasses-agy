import { PassThrough } from "node:stream";
import type { AcpTransport } from "../../src/acp/client.js";
import { LfLineSplitter } from "../../src/acp/framing.js";

export interface MockRpcMessage {
  jsonrpc: "2.0";
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export class MockAcpHarness {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly sentRequests: MockRpcMessage[] = [];
  private exitCb: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = null;
  private splitter = new LfLineSplitter();
  private inboundId = 1000;
  private pendingInbound = new Map<string | number, (msg: MockRpcMessage) => void>();

  constructor(
    onRequest: (
      msg: MockRpcMessage,
      reply: (result: unknown) => void,
      replyError: (code: number, message: string) => void,
    ) => void,
  ) {
    this.stdin.on("data", (chunk: Buffer) => {
      for (const line of this.splitter.push(chunk)) {
        const msg = JSON.parse(line) as MockRpcMessage;
        this.sentRequests.push(msg);

        // Response to an inbound request sent by the mock agent
        if (msg.id !== undefined && !msg.method) {
          const resolver = this.pendingInbound.get(msg.id);
          if (resolver) {
            this.pendingInbound.delete(msg.id);
            resolver(msg);
          }
          continue;
        }

        if (msg.method && msg.id !== undefined) {
          onRequest(
            msg,
            (result) => this.pushLine({ jsonrpc: "2.0", id: msg.id, result }),
            (code, message) => this.pushLine({ jsonrpc: "2.0", id: msg.id, error: { code, message } }),
          );
        } else if (msg.method) {
          onRequest(
            msg,
            () => {},
            () => {},
          );
        }
      }
    });
  }

  createTransport(): AcpTransport {
    return {
      stdin: this.stdin,
      stdout: this.stdout,
      stderr: this.stderr,
      kill: () => {
        this.exitCb?.(0, "SIGTERM");
      },
      onExit: (cb) => {
        this.exitCb = cb;
      },
    };
  }

  pushLine(payload: unknown): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`);
  }

  emitUpdate(sessionId: string, update: Record<string, unknown>): void {
    this.pushLine({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update },
    });
  }

  requestClient(method: string, params: Record<string, unknown>): Promise<MockRpcMessage> {
    const id = this.inboundId++;
    return new Promise((resolve) => {
      this.pendingInbound.set(id, resolve);
      this.pushLine({ jsonrpc: "2.0", id, method, params });
    });
  }

  simulateCrash(code = 1): void {
    this.exitCb?.(code, null);
  }
}
