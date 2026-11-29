import { describe, expect, it } from "vitest";
import { AgyAcpClient } from "../src/acp/client.js";
import type { EvenMessage } from "../src/even/events.js";
import { AgySession, CANCEL_OPTION_LABEL } from "../src/even/session.js";
import { MockAcpHarness } from "./helpers/mock-acp.js";

function createTestSession(opts?: {
  onPrompt?: (harness: MockAcpHarness, reply: (r: unknown) => void) => void;
  onSetConfig?: (params: Record<string, unknown>, reply: (r: unknown) => void) => void;
}) {
  let harness!: MockAcpHarness;
  harness = new MockAcpHarness((msg, reply) => {
    if (msg.method === "initialize") {
      reply({ protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.20" } });
    } else if (msg.method === "session/new") {
      reply({
        sessionId: "sess-1",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "gemini-4-neon",
            options: [
              { value: "gemini-4-neon", name: "Gemini 4 Neon" },
              { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
            ],
          },
          {
            id: "thought_level",
            name: "Thinking Level",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
              { value: "xhigh", name: "Extra" },
            ],
          },
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: "default",
            options: [
              { value: "default", name: "Default" },
              { value: "plan", name: "Plan" },
            ],
          },
        ],
        _meta: { antigravity: { tier: { name: "Google AI Ultra", id: "g1-ultra-tier" } } },
      });
    } else if (msg.method === "session/prompt") {
      if (opts?.onPrompt) {
        opts.onPrompt(harness, reply);
      } else {
        reply({ stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 25 } });
      }
    } else if (msg.method === "session/set_config_option") {
      if (opts?.onSetConfig) {
        opts.onSetConfig(msg.params ?? {}, reply);
      } else {
        reply({});
      }
    }
  });

  const client = new AgyAcpClient({ spawnTransport: () => harness.createTransport() });
  const events: EvenMessage[] = [];
  const session = new AgySession(client, (_sid, msg) => events.push(msg), {
    wireProvider: "claude",
    permissionTimeoutMs: 500,
    questionTimeoutMs: 500,
  });

  client.onSessionUpdate((n) => {
    if (n.sessionId === session.sessionId) session.handleUpdate(n.update);
  });

  return { harness, client, session, events };
}

describe("AgySession", () => {
  it("streams thinking, text, tool calls, plan progress, usage, and result", async () => {
    const { harness, client, session, events } = createTestSession({
      onPrompt: (h, reply) => {
        h.emitUpdate("sess-1", {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thinking..." },
        });
        h.emitUpdate("sess-1", {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Checking file." },
        });
        h.emitUpdate("sess-1", {
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          name: "view_file",
          kind: "read",
          title: "Read src/index.ts",
          rawInput: { Path: "/repo/src/index.ts", StartLine: 1, EndLine: 20 },
          status: "in_progress",
        });
        h.emitUpdate("sess-1", {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "export {};" } }],
        });
        h.emitUpdate("sess-1", {
          sessionUpdate: "plan",
          entries: [
            { content: "Read file", status: "completed" },
            { content: "Run tests", status: "in_progress" },
          ],
        });
        h.emitUpdate("sess-1", {
          sessionUpdate: "usage_update",
          used: 420,
          size: 100000,
        });
        h.emitUpdate("sess-1", {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Done." },
        });
        setTimeout(() => {
          reply({ stopReason: "end_turn", usage: { inputTokens: 500, outputTokens: 40 } });
        }, 15);
      },
    });

    await session.startNew();
    await session.run("inspect index.ts");

    expect(events.map((e) => e.type)).toEqual([
      "user_prompt",
      "status", // busy
      "status", // think_start
      "status", // think_end
      "status", // text_start
      "text_delta",
      "status", // text_end
      "tool_start",
      "tool_end",
      "task_progress",
      "running_stats",
      "status", // text_start
      "text_delta",
      "status", // text_end
      "result",
      "status", // idle
    ]);

    const toolEnd = events.find((e) => e.type === "tool_end");
    expect(toolEnd).toMatchObject({
      type: "tool_end",
      name: "Read",
      summary: "Read index.ts (lines 1-20)",
      detail: { output: "export {};" },
    });

    const taskProgress = events.find((e) => e.type === "task_progress");
    expect(taskProgress).toEqual({
      type: "task_progress",
      completed: 1,
      total: 2,
      current: "Run tests",
    });

    const result = events.find((e) => e.type === "result");
    expect(result).toMatchObject({
      type: "result",
      success: true,
      text: "Checking file.Done.",
      inputTokens: 500,
      outputTokens: 40,
      provider: "claude",
    });

    void harness;
    client.stop();
  });

  it("handles permission requests for allow, allowAlways, deny, and timeout", async () => {
    const { client, session, events } = createTestSession();
    await session.startNew();

    // Allow once
    const p1 = session.handlePermissionRequest({
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tc-cmd",
        name: "run_command",
        kind: "execute",
        title: "Run npm test",
        rawInput: { CommandLine: "npm test" },
      },
      options: [
        { optionId: "once", name: "Allow once", kind: "allow_once" },
        { optionId: "always", name: "Always allow", kind: "allow_always" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    });
    expect(session.status).toBe("awaiting");
    expect(session.respondPermission("allowAlways")).toBe(true);
    expect(await p1).toEqual({ outcome: { outcome: "selected", optionId: "always" } });

    const permReq = events.find((e) => e.type === "permission_request");
    expect(permReq).toMatchObject({
      type: "permission_request",
      toolName: "Bash",
      description: "Bash npm test",
      detail: "npm test",
    });

    // Timeout falls back to deny option
    const p2 = session.handlePermissionRequest({
      sessionId: "sess-1",
      toolCall: { toolCallId: "tc-2", title: "Delete file" },
      options: [
        { optionId: "once", name: "Allow", kind: "allow_once" },
        { optionId: "no", name: "Deny", kind: "reject_once" },
      ],
    });
    expect(await p2).toEqual({ outcome: { outcome: "selected", optionId: "no" } });

    client.stop();
  });

  it("handles selectable, cancellable, and freeform elicitations", async () => {
    const { client, session, events } = createTestSession();
    await session.startNew();

    // Single-select form elicitation
    const e1 = session.handleElicitationRequest({
      sessionId: "sess-1",
      mode: "form",
      message: "Choose target",
      elicitationId: "el-1",
      requestedSchema: {
        type: "object",
        properties: {
          env: {
            type: "string",
            title: "Environment",
            oneOf: [
              { const: "staging", title: "Staging" },
              { const: "prod", title: "Production" },
            ],
          },
        },
      },
    });
    expect(session.awaitingQuestion).toBe(true);
    session.respondQuestion(JSON.stringify({ "Choose target": "Staging" }));
    expect(await e1).toEqual({ action: "accept", content: { env: "staging" } });

    // Cancel option
    const e2 = session.handleElicitationRequest({
      sessionId: "sess-1",
      mode: "form",
      message: "Confirm",
      requestedSchema: {
        type: "object",
        properties: { ok: { type: "string", enum: ["yes", "no"] } },
      },
    });
    session.respondQuestion(CANCEL_OPTION_LABEL);
    expect(await e2).toEqual({ action: "cancel" });

    // Freeform input defers to conversational text instead of trapping Even App
    const e3 = await session.handleElicitationRequest({
      sessionId: "sess-1",
      mode: "form",
      message: "What should the commit message be?",
      requestedSchema: {
        type: "object",
        properties: { msg: { type: "string" } },
      },
    });
    expect(e3).toEqual({ action: "decline" });
    expect(events.some((e) => e.type === "text_delta" && e.text.includes("commit message"))).toBe(
      true,
    );

    client.stop();
  });

  it("handles /status, spoken model switches, and /effort inline without an LLM turn", async () => {
    const setCalls: Array<Record<string, unknown>> = [];
    const { harness, client, session, events } = createTestSession({
      onSetConfig: (params, reply) => {
        setCalls.push(params);
        reply({});
      },
    });
    await session.startNew();

    await session.run("/status");
    expect(events.some((e) => e.type === "text_delta" && e.text.includes("Google AI Ultra"))).toBe(
      true,
    );

    await session.run("switch model to claude opus");
    expect(setCalls[0]).toEqual({
      sessionId: "sess-1",
      configId: "model",
      value: "claude-opus-5-5",
    });

    await session.run("/effort xhigh");
    expect(setCalls[1]).toEqual({
      sessionId: "sess-1",
      configId: "thought_level",
      value: "xhigh",
    });

    // Ensure session/prompt was never sent for slash/voice control commands
    expect(harness.sentRequests.some((r) => r.method === "session/prompt")).toBe(false);

    client.stop();
  });

  it("cancels pending permissions and sends session/cancel on interrupt()", async () => {
    const { harness, client, session } = createTestSession({
      onPrompt: (_h, reply) => {
        setTimeout(() => reply({ stopReason: "cancelled" }), 80);
      },
    });
    await session.startNew();

    const runPromise = session.run("long task");
    await new Promise((r) => setTimeout(r, 10));

    const permPromise = session.handlePermissionRequest({
      sessionId: "sess-1",
      toolCall: { toolCallId: "tc-x", title: "Run shell" },
      options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }],
    });

    session.interrupt();
    expect(await permPromise).toEqual({ outcome: { outcome: "cancelled" } });
    await runPromise;

    expect(harness.sentRequests.some((r) => r.method === "session/cancel")).toBe(true);
    client.stop();
  });

  it("surfaces run_workflow description and script details across tool_start, permission_request, and tool_end", async () => {
    const { client, session, events } = createTestSession();
    await session.startNew();

    // 1. tool_call arrives with rawInput (Description + Script + Cwd)
    session.handleUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-wf-1",
      name: "run_workflow",
      title: "Run run_workflow",
      rawInput: {
        Cwd: "/home/user/project/data",
        Description: "Check sentinel status",
        Script: "import subprocess\n# run check\nsubprocess.run('ls -la', shell=True)",
      },
      status: "in_progress",
    });

    const startEvt = events.find((e) => e.type === "tool_start");
    expect(startEvt).toEqual({
      type: "tool_start",
      name: "Workflow: Check sentinel status",
      toolId: "tc-wf-1",
    });

    // 2. permission_request omits rawInput and only sends toolCallId + generic title
    const permPromise = session.handlePermissionRequest({
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tc-wf-1",
        name: "run_workflow",
        title: "Run run_workflow",
      },
      options: [
        { optionId: "allow-1", name: "Allow", kind: "allow_once" },
        { optionId: "deny-1", name: "Deny", kind: "reject_once" },
      ],
    });

    const permReq = events.find((e) => e.type === "permission_request");
    expect(permReq).toMatchObject({
      type: "permission_request",
      toolName: "Workflow",
      description: "Workflow: Check sentinel status",
    });
    if (permReq?.type === "permission_request") {
      expect(permReq.detail).toContain("Check sentinel status");
      expect(permReq.detail).toContain("[data]");
      expect(permReq.detail).toContain("subprocess.run('ls -la', shell=True)");
      expect(permReq.detail.length).toBeLessThanOrEqual(160);
      expect(permReq.detail).not.toBe("Run run_workflow");
    }

    session.respondPermission("allow");
    expect(await permPromise).toEqual({ outcome: { outcome: "selected", optionId: "allow-1" } });

    const permResult = events.find((e) => e.type === "permission_result");
    expect(permResult).toMatchObject({
      type: "permission_result",
      toolName: "Workflow",
      summary: "Workflow: Check sentinel status",
      decision: "allowed",
    });

    // 3. tool_call_update completes the workflow
    session.handleUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-wf-1",
      status: "completed",
      rawOutput: { Output: "ALL_OK" },
    });

    const endEvt = events.find((e) => e.type === "tool_end");
    expect(endEvt).toMatchObject({
      type: "tool_end",
      name: "Workflow",
      toolId: "tc-wf-1",
      summary: "Workflow: Check sentinel status",
      detail: { output: "ALL_OK" },
    });

    // 4. update_steps surfaces concise step summary and emits task_progress
    session.handleUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-steps-1",
      name: "update_steps",
      title: "Run update_steps",
      rawInput: {
        steps: [
          { title: "Inspect payloads", status: "done" },
          { title: "Update summarizer", status: "in_progress" },
          { title: "Run tests", status: "pending" },
        ],
      },
      status: "completed",
    });

    expect(events).toContainEqual({
      type: "task_progress",
      completed: 1,
      total: 3,
      current: "Update summarizer",
    });
    const stepsEnd = events.find((e) => e.type === "tool_end" && e.toolId === "tc-steps-1");
    expect(stepsEnd).toMatchObject({
      name: "Steps",
      summary: "Steps (1/3): Update summarizer",
    });

    client.stop();
  });
});
