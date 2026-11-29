import { afterEach, describe, expect, it } from "vitest";
import { AgyAcpClient } from "../src/acp/client.js";
import { startServer, type BridgeServerHandle } from "../src/server/server.js";
import { MockAcpHarness } from "./helpers/mock-acp.js";

const servers: BridgeServerHandle[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()!.close();
  }
});

describe("Even Terminal Bridge HTTP + SSE server", () => {
  it("enforces bearer/query auth and serves the full /api contract with live SSE streaming", async () => {
    let harness!: MockAcpHarness;
    let promptReply!: (result: unknown) => void;
    harness = new MockAcpHarness((msg, reply) => {
      if (msg.method === "initialize") {
        reply({ protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.20" } });
      } else if (msg.method === "session/list") {
        reply({ sessions: [] });
      } else if (msg.method === "session/new") {
        reply({ sessionId: "srv-sess-1" });
      } else if (msg.method === "session/prompt") {
        promptReply = reply;
        harness.emitUpdate("srv-sess-1", {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Working on it..." },
        });
        void harness
          .requestClient("session/request_permission", {
            sessionId: "srv-sess-1",
            toolCall: {
              toolCallId: "tc-srv-1",
              name: "run_command",
              kind: "execute",
              title: "Run tests",
              rawInput: { CommandLine: "vitest run" },
            },
            options: [
              { optionId: "allow-1", name: "Yes", kind: "allow_once" },
              { optionId: "deny-1", name: "No", kind: "reject_once" },
            ],
          })
          .then((permOutcome) => {
            harness.emitUpdate("srv-sess-1", {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: ` Approved=${JSON.stringify(permOutcome.result)}`,
              },
            });
            promptReply({ stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 10 } });
          });
      }
    });

    const client = new AgyAcpClient({ spawnTransport: () => harness.createTransport() });
    const srv = await startServer({
      port: 0,
      host: "127.0.0.1",
      token: "secret-tok",
      logRequests: false,
      client,
      cwd: process.cwd(),
    });
    servers.push(srv);

    const base = `http://127.0.0.1:${srv.port}`;

    // Health is unauthenticated
    const healthRes = await fetch(`${base}/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({ ok: true, backend: "agy" });

    // Auth required on /api/*
    const unauth = await fetch(`${base}/api/info`);
    expect(unauth.status).toBe(401);

    // /api/info & /api/update-check & /api/sessions
    const infoRes = await fetch(`${base}/api/info?token=secret-tok`);
    expect(infoRes.status).toBe(200);
    expect(await infoRes.json()).toMatchObject({ provider: "claude", extra: { backend: "agy" } });

    const updRes = await fetch(`${base}/api/update-check`, {
      headers: { Authorization: "Bearer secret-tok" },
    });
    expect(updRes.status).toBe(200);
    expect(await updRes.json()).toMatchObject({ packageName: "even-terminal-agy" });

    // POST /api/prompt
    const promptRes = await fetch(`${base}/api/prompt`, {
      method: "POST",
      headers: {
        Authorization: "Bearer secret-tok",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: "Run the tests" }),
    });
    expect(promptRes.status).toBe(202);
    const promptJson = (await promptRes.json()) as { sessionId: string; provider: string };
    expect(promptJson).toEqual({ ok: true, sessionId: "srv-sess-1", provider: "claude" });

    // Wait briefly for permission_request to arrive
    await new Promise((r) => setTimeout(r, 30));

    // Check /api/status is awaiting
    const statusRes = await fetch(`${base}/api/status?sessionId=srv-sess-1&token=secret-tok`);
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({ state: "awaiting", sessionId: "srv-sess-1" });

    // Connect SSE with needReplay=true to confirm buffered events replay mid-turn
    const abortCtrl = new AbortController();
    const sseRes = await fetch(
      `${base}/api/events?sessionId=srv-sess-1&needReplay=true&token=secret-tok`,
      { signal: abortCtrl.signal },
    );
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseText = "";

    // Approve permission over REST
    const permRes = await fetch(`${base}/api/permission-response`, {
      method: "POST",
      headers: {
        Authorization: "Bearer secret-tok",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ sessionId: "srv-sess-1", decision: "allow" }),
    });
    expect(permRes.status).toBe(200);

    // Read SSE chunks until idle
    while (!sseText.includes('"state":"idle"')) {
      const { value, done } = await reader.read();
      if (done) break;
      sseText += decoder.decode(value, { stream: true });
    }
    abortCtrl.abort();

    expect(sseText).toContain('"type":"user_prompt"');
    expect(sseText).toContain('"type":"permission_request"');
    expect(sseText).toContain('"type":"permission_result"');
    expect(sseText).toContain('"type":"result"');
    expect(sseText).toContain('allow-1');

    // Poll /api/messages?after=0
    const msgsRes = await fetch(`${base}/api/messages?sessionId=srv-sess-1&after=0&token=secret-tok`);
    const msgsJson = (await msgsRes.json()) as { messages: Array<{ id: number; type: string }>; state: string };
    expect(msgsJson.state).toBe("idle");
    expect(msgsJson.messages.some((m) => m.type === "result")).toBe(true);

    // Malformed URI encoding returns 400 instead of 500
    const badUriRes = await fetch(`${base}/api/sessions/%E0%A4%A/history?token=secret-tok`);
    expect(badUriRes.status).toBe(400);

    // Wrong token of different or same length is rejected
    const wrongShort = await fetch(`${base}/api/info?token=bad`);
    expect(wrongShort.status).toBe(401);
    const wrongSameLen = await fetch(`${base}/api/info?token=secret-toX`);
    expect(wrongSameLen.status).toBe(401);
  });
});
