import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgyAcpClient } from "../src/acp/client.js";
import type { EvenMessage } from "../src/even/events.js";
import { createAgyProvider } from "../src/even/provider.js";
import { MockAcpHarness } from "./helpers/mock-acp.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("createAgyProvider", () => {
  it("lists sessions, gets info, replays history via session/load, and handles prompts", async () => {
    let harness!: MockAcpHarness;
    harness = new MockAcpHarness((msg, reply) => {
      if (msg.method === "initialize") {
        reply({ protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.20" } });
      } else if (msg.method === "session/list") {
        reply({
          sessions: [
            {
              sessionId: "existing-1",
              cwd: "/tmp/proj",
              title: "Old Task",
              updatedAt: "2026-11-29T08:00:00Z",
            },
          ],
        });
      } else if (msg.method === "session/load") {
        harness.emitUpdate("existing-1", {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Hello agy" },
        });
        harness.emitUpdate("existing-1", {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Hello user" },
        });
        reply({ sessionId: "existing-1" });
      } else if (msg.method === "session/new") {
        reply({
          sessionId: "new-1",
          configOptions: [
            { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
          ],
          _meta: { antigravity: { tier: { name: "Google AI Ultra" } } },
        });
      } else if (msg.method === "session/prompt") {
        const sid = String(msg.params?.sessionId ?? "");
        harness.emitUpdate(sid, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Pong" },
        });
        reply({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2 } });
      }
    });

    const client = new AgyAcpClient({ spawnTransport: () => harness.createTransport() });
    const emitted: Array<{ sid: string; msg: EvenMessage }> = [];
    const provider = createAgyProvider((sid, msg) => emitted.push({ sid, msg }), {
      client,
      cwd: "/tmp/proj",
    });

    const sessions = await provider.listSessions(10);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: "existing-1",
      title: "Old Task",
      provider: "claude",
      status: "idle",
    });

    // Replay history without polluting live stream
    const history = await provider.getHistory("existing-1", 10);
    expect(history).toEqual([
      { role: "user", text: "Hello agy" },
      { role: "assistant", text: "Hello user" },
    ]);
    expect(emitted).toHaveLength(0);

    // New prompt
    const promptRes = await provider.prompt(undefined, "Ping");
    expect(promptRes).toEqual({ sessionId: "new-1", provider: "claude" });

    await new Promise((r) => setTimeout(r, 30));
    expect(emitted.some((e) => e.sid === "new-1" && e.msg.type === "text_delta" && e.msg.text === "Pong")).toBe(
      true,
    );

    const info = await provider.getInfo();
    expect(info.provider).toBe("claude");
    expect(info.model).toBe("Gemini 4 Neon");
    expect(info.account).toMatchObject({ agent: "agy", tier: "Google AI Ultra" });

    provider.close?.();
  });

  it("handles -32000 unauthenticated gracefully and reads local transcript cache fallback", async () => {
    const fakeGemini = mkdtempSync(join(tmpdir(), "agy-gemini-"));
    tempDirs.push(fakeGemini);

    const cacheDir = join(fakeGemini, "antigravity-cli", "cache");
    const brainDir = join(fakeGemini, "antigravity-cli", "brain", "local-1", ".system_generated", "logs");
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(brainDir, { recursive: true });
    writeFileSync(
      join(cacheDir, "last_conversations.json"),
      JSON.stringify({ "/tmp/repo": "local-1" }),
    );
    writeFileSync(
      join(brainDir, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>Fix bug</USER_REQUEST>" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", content: "Fixed!" }),
      ].join("\n"),
    );

    const harness = new MockAcpHarness((msg, reply, replyError) => {
      if (msg.method === "initialize") reply({ protocolVersion: 1 });
      else if (msg.method === "session/list") replyError(-32000, "Authentication required");
    });

    const client = new AgyAcpClient({ spawnTransport: () => harness.createTransport() });
    const provider = createAgyProvider(() => {}, {
      client,
      cwd: "/tmp/repo",
      geminiDir: fakeGemini,
    });

    const sessions = await provider.listSessions(10);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].id).toBe("local-1");

    const history = await provider.getHistory("local-1", 10);
    expect(history).toEqual([
      { role: "user", text: "Fix bug" },
      { role: "assistant", text: "Fixed!" },
    ]);

    provider.close?.();
  });
});
