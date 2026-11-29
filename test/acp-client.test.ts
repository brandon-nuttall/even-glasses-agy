import { describe, expect, it } from "vitest";
import { AcpRpcError, AgyAcpClient } from "../src/acp/client.js";
import { MockAcpHarness } from "./helpers/mock-acp.js";

describe("AgyAcpClient", () => {
  it("initializes, lists sessions, and handles session/update notifications", async () => {
    const harness = new MockAcpHarness((msg, reply) => {
      if (msg.method === "initialize") {
        reply({
          protocolVersion: 1,
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.20" },
        });
      } else if (msg.method === "session/list") {
        reply({
          sessions: [{ sessionId: "s1", cwd: "/tmp/proj", title: "Demo", updatedAt: "2026-11-29T00:00:00Z" }],
        });
      }
    });

    const client = new AgyAcpClient({
      spawnTransport: () => harness.createTransport(),
    });

    const updates: unknown[] = [];
    client.onSessionUpdate((n) => updates.push(n));

    const init = await client.initialize();
    expect(init.agentInfo?.name).toBe("Antigravity ACP Server");

    const list = await client.listSessions({ cwd: "/tmp/proj" });
    expect(list.sessions).toHaveLength(1);
    expect(list.sessions[0].sessionId).toBe("s1");

    harness.emitUpdate("s1", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "hi" },
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(updates).toHaveLength(1);

    client.stop();
  });

  it("preserves AcpRpcError code -32000 for authentication required", async () => {
    const harness = new MockAcpHarness((msg, reply, replyError) => {
      if (msg.method === "initialize") {
        reply({ protocolVersion: 1 });
      } else if (msg.method === "session/list") {
        replyError(-32000, "Authentication required");
      }
    });

    const client = new AgyAcpClient({
      spawnTransport: () => harness.createTransport(),
    });

    await expect(client.listSessions()).rejects.toMatchObject({
      code: -32000,
      isAuthRequired: true,
    });
    try {
      await client.listSessions();
    } catch (err) {
      expect(err).toBeInstanceOf(AcpRpcError);
      expect((err as AcpRpcError).isAuthRequired).toBe(true);
    }
    client.stop();
  });

  it("routes inbound permission and elicitation requests and returns -32601 for unknown methods", async () => {
    const harness = new MockAcpHarness((msg, reply) => {
      if (msg.method === "initialize") reply({ protocolVersion: 1 });
    });

    const client = new AgyAcpClient({
      spawnTransport: () => harness.createTransport(),
    });
    client.setPermissionHandler(async (req) => ({
      outcome: { outcome: "selected", optionId: req.options[0].optionId },
    }));
    client.setElicitationHandler(async () => ({
      action: "accept",
      content: { choice: "A" },
    }));

    await client.initialize();

    const permRes = await harness.requestClient("session/request_permission", {
      sessionId: "s1",
      toolCall: { toolCallId: "t1", title: "Run tests" },
      options: [{ optionId: "opt-allow", name: "Allow", kind: "allow_once" }],
    });
    expect(permRes.result).toEqual({ outcome: { outcome: "selected", optionId: "opt-allow" } });

    const elicitRes = await harness.requestClient("elicitation/create", {
      sessionId: "s1",
      mode: "form",
      message: "Pick one",
    });
    expect(elicitRes.result).toEqual({ action: "accept", content: { choice: "A" } });

    const unknownRes = await harness.requestClient("unknown/method", {});
    expect(unknownRes.error?.code).toBe(-32601);

    client.stop();
  });

  it("rejects in-flight requests on process crash and reconnects on next call", async () => {
    let spawns = 0;
    let activeHarness!: MockAcpHarness;
    const client = new AgyAcpClient({
      spawnTransport: () => {
        spawns++;
        activeHarness = new MockAcpHarness((msg, reply) => {
          if (msg.method === "initialize") reply({ protocolVersion: 1 });
          else if (msg.method === "session/list" && spawns === 2) reply({ sessions: [] });
        });
        return activeHarness.createTransport();
      },
    });

    await client.initialize();
    const pending = client.listSessions();
    await new Promise((r) => setTimeout(r, 10));
    activeHarness.simulateCrash(1);
    await expect(pending).rejects.toThrow(/exited/);

    const list2 = await client.listSessions();
    expect(list2.sessions).toEqual([]);
    expect(spawns).toBe(2);
    client.stop();
  });

  it("cleans up the transport if initialize fails and recovers on retry", async () => {
    let spawns = 0;
    let kills = 0;
    const client = new AgyAcpClient({
      spawnTransport: () => {
        spawns++;
        const attempt = spawns;
        const harness = new MockAcpHarness((msg, reply, replyError) => {
          if (msg.method === "initialize") {
            if (attempt === 1) replyError(-32603, "Startup failure");
            else reply({ protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.20" } });
          }
        });
        const transport = harness.createTransport();
        const origKill = transport.kill;
        transport.kill = () => {
          kills++;
          origKill();
        };
        return transport;
      },
    });

    await expect(client.initialize()).rejects.toThrow("Startup failure");
    expect(kills).toBe(1);
    expect(client.isConnected).toBe(false);

    const ok = await client.initialize();
    expect(ok.protocolVersion).toBe(1);
    expect(spawns).toBe(2);
    client.stop();
  });
});
