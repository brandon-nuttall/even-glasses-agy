import { existsSync } from "node:fs";
import type {
  AcpModesState,
  AcpModelsState,
  CreateElicitationRequest,
  CreateElicitationResponse,
  ElicitationPropertySchema,
  NewSessionResponse,
  PermissionOption,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionUpdate,
  ToolCallContent,
  ToolCallLocation,
  ToolKind,
} from "../acp/types.js";
import type { AgyAcpClient } from "../acp/client.js";
import { findConfigOption, matchConfigOptionValue, parseGlassesCommand } from "./commands.js";
import type { Emit, HistoryItem, ProviderDecision, SessionState, WireProvider } from "./events.js";
import {
  detailFromToolCall,
  formatToolStartName,
  normalizeToolDisplayName,
  stringifyToolOutput,
  summarizeAgyToolCall,
  truncateText,
} from "./summarize.js";

export const CANCEL_OPTION_LABEL = "✕ Cancel";
const MAX_HISTORY_STORED = 40;

interface TrackedToolCall {
  toolCallId: string;
  rawName?: string | null;
  name: string;
  kind?: ToolKind | null;
  title?: string | null;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: ToolCallContent[] | null;
  locations?: ToolCallLocation[] | null;
  started: boolean;
  ended: boolean;
}

interface PendingPermission {
  toolName: string;
  summary: string;
  optionByKey: Map<ProviderDecision, string>;
  resolve: (decision: ProviderDecision | "cancelled") => void;
  timer: NodeJS.Timeout;
}

interface PendingQuestion {
  promptText: string;
  fieldName: string;
  multiSelect: boolean;
  valueByLabel: Map<string, unknown>;
  resolve: (answer: string | null) => void;
  timer: NodeJS.Timeout;
}

export interface AgySessionOptions {
  wireProvider: WireProvider;
  permissionTimeoutMs?: number;
  questionTimeoutMs?: number;
  onTitleChange?: (sessionId: string, title: string) => void;
}

export class AgySession {
  private readonly client: AgyAcpClient;
  private readonly emit: Emit;
  private readonly wireProvider: WireProvider;
  private readonly permissionTimeoutMs: number;
  private readonly questionTimeoutMs: number;
  private readonly onTitleChange?: (sessionId: string, title: string) => void;

  sessionId?: string;
  cwd: string = process.cwd();
  title = "";
  updatedAt: string = new Date().toISOString();
  tierName = "";
  models: AcpModelsState | null = null;
  modes: AcpModesState | null = null;
  configOptions: SessionConfigOption[] = [];

  private _busy = false;
  private replaying = false;
  private currentBlock: "thinking" | "text" | null = null;
  private turnStartMs = 0;
  private turns = 0;
  private inputTokens = 0;
  private outputTokens = 0;
  private costUsd = 0;
  private assistantText = "";
  private replayUserBuf = "";
  private replayAssistantBuf = "";
  private statsTimer: NodeJS.Timeout | null = null;

  private toolCalls = new Map<string, TrackedToolCall>();
  private pendingPermissions: PendingPermission[] = [];
  private pendingQuestions: PendingQuestion[] = [];
  private promptQueue: string[] = [];
  readonly history: HistoryItem[] = [];

  constructor(client: AgyAcpClient, emit: Emit, opts: AgySessionOptions) {
    this.client = client;
    this.emit = emit;
    this.wireProvider = opts.wireProvider;
    this.permissionTimeoutMs = opts.permissionTimeoutMs ?? 60_000;
    this.questionTimeoutMs = opts.questionTimeoutMs ?? 120_000;
    this.onTitleChange = opts.onTitleChange;
  }

  get busy(): boolean {
    return this._busy;
  }

  get awaitingQuestion(): boolean {
    return this.pendingQuestions.length > 0;
  }

  get status(): SessionState {
    if (this.pendingPermissions.length > 0 || this.pendingQuestions.length > 0) {
      return "awaiting";
    }
    return this._busy ? "busy" : "idle";
  }

  get currentModelDisplay(): string {
    const modelOpt = findConfigOption(this.configOptions, "model");
    if (modelOpt && typeof modelOpt.currentValue === "string") {
      const opt = modelOpt.options?.find((o) => o.value === modelOpt.currentValue);
      const base = opt?.name || modelOpt.currentValue;
      const effortOpt = findConfigOption(this.configOptions, "thought_level");
      if (effortOpt && typeof effortOpt.currentValue === "string") {
        const eff = effortOpt.options?.find((o) => o.value === effortOpt.currentValue);
        return `${base} (${eff?.name || effortOpt.currentValue})`;
      }
      return base;
    }
    if (this.models?.currentModelId) {
      const found = this.models.availableModels.find(
        (m) => m.modelId === this.models?.currentModelId,
      );
      return found?.name || this.models.currentModelId;
    }
    return "";
  }

  applySessionMetadata(meta: NewSessionResponse): void {
    this.sessionId = meta.sessionId;
    if (meta.models !== undefined) this.models = meta.models ?? null;
    if (meta.modes !== undefined) this.modes = meta.modes ?? null;
    if (Array.isArray(meta.configOptions)) this.configOptions = meta.configOptions;
    if (meta._meta?.antigravity?.tier?.name) {
      this.tierName = meta._meta.antigravity.tier.name;
    }
  }

  private resolveSessionCwd(cwd?: string, fallback?: string): string {
    if (cwd) {
      if (this.client.isRemoteSocket || existsSync(cwd)) {
        return cwd;
      }
    }
    return fallback || process.cwd();
  }

  async startNew(cwd?: string): Promise<string> {
    const resolvedCwd = this.resolveSessionCwd(cwd);
    this.cwd = resolvedCwd;
    const res = await this.client.newSession({
      cwd: resolvedCwd,
      mcpServers: [],
    });
    this.applySessionMetadata(res);
    this.updatedAt = new Date().toISOString();
    return res.sessionId;
  }

  async resumeOrLoad(sessionId: string, cwd?: string): Promise<void> {
    const resolvedCwd = this.resolveSessionCwd(cwd, this.cwd);
    this.cwd = resolvedCwd;
    this.sessionId = sessionId;

    try {
      const res = await this.client.resumeSession({
        sessionId,
        cwd: resolvedCwd,
        mcpServers: [],
      });
      this.applySessionMetadata(res);
      return;
    } catch {
      // Fall back to session/load if resume isn't available for this session
    }

    await this.loadHistory(sessionId, resolvedCwd);
  }

  async loadHistory(sessionId: string, cwd?: string): Promise<HistoryItem[]> {
    const resolvedCwd = this.resolveSessionCwd(cwd, this.cwd);
    this.cwd = resolvedCwd;
    this.sessionId = sessionId;
    this.replaying = true;
    this.replayUserBuf = "";
    this.replayAssistantBuf = "";
    this.history.length = 0;

    try {
      const res = await this.client.loadSession({
        sessionId,
        cwd: resolvedCwd,
        mcpServers: [],
      });
      this.applySessionMetadata(res);
      this.flushReplayBuffers();
    } finally {
      this.replaying = false;
    }
    return [...this.history];
  }

  enqueue(text: string): void {
    this.promptQueue.push(text);
  }

  async run(text: string): Promise<void> {
    if (!this.sessionId) {
      await this.startNew(this.cwd);
    }

    const cmd = parseGlassesCommand(text);
    if (cmd) {
      this.emitMsg({ type: "user_prompt", text });
      await this.handleCommand(cmd);
      return;
    }

    if (this._busy) {
      this.enqueue(text);
      return;
    }

    this._busy = true;
    this.turnStartMs = Date.now();
    this.currentBlock = null;
    this.assistantText = "";
    this.toolCalls.clear();
    this.updatedAt = new Date().toISOString();
    if (!this.title) {
      this.title = truncateText(text, 64);
    }
    this.pushHistory("user", text);

    this.emitMsg({ type: "user_prompt", text });
    this.emitStatus("busy");

    this.stopStatsTimer();
    this.statsTimer = setInterval(() => this.emitRunningStats(), 10_000);

    try {
      const res = await this.client.prompt({
        sessionId: this.sessionId!,
        prompt: [{ type: "text", text }],
      });

      this.closeOpenBlock();
      this.stopStatsTimer();
      this.turns += 1;

      if (res.usage) {
        if (typeof res.usage.inputTokens === "number") {
          this.inputTokens = res.usage.inputTokens;
        }
        if (typeof res.usage.outputTokens === "number") {
          this.outputTokens = res.usage.outputTokens;
        }
      }

      if (this.assistantText.trim()) {
        this.pushHistory("assistant", this.assistantText.trim());
      }

      const interrupted = res.stopReason === "cancelled";
      const success = !interrupted;
      const resultText = interrupted ? "Interrupted by user" : this.assistantText;

      this.emitMsg({
        type: "result",
        success,
        text: resultText,
        sessionId: this.sessionId ?? "",
        costUsd: this.costUsd,
        provider: this.wireProvider,
        turns: this.turns,
        durationMs: this.turnStartMs ? Date.now() - this.turnStartMs : 0,
        inputTokens: this.inputTokens,
        outputTokens: this.outputTokens,
      });
    } catch (err) {
      this.closeOpenBlock();
      this.stopStatsTimer();
      const message = err instanceof Error ? err.message : String(err);
      this.emitMsg({ type: "error", message });
      this.emitMsg({
        type: "result",
        success: false,
        text: message,
        sessionId: this.sessionId ?? "",
        costUsd: this.costUsd,
        provider: this.wireProvider,
        turns: this.turns,
        durationMs: this.turnStartMs ? Date.now() - this.turnStartMs : 0,
        inputTokens: this.inputTokens,
        outputTokens: this.outputTokens,
      });
    } finally {
      this._busy = false;
      this.clearPendingPromptsAsCancelled();
      if (this.promptQueue.length > 0) {
        const next = this.promptQueue.shift()!;
        void this.run(next);
      } else {
        this.emitStatus("idle");
      }
    }
  }

  handleUpdate(update: SessionUpdate): void {
    if (this.replaying) {
      this.handleReplayUpdate(update);
      return;
    }

    switch (update.sessionUpdate) {
      case "agent_thought_chunk": {
        if (this.currentBlock === "text") {
          this.emitStatus("text_end");
          this.currentBlock = null;
        }
        if (this.currentBlock !== "thinking") {
          this.currentBlock = "thinking";
          this.emitStatus("think_start");
        }
        break;
      }

      case "agent_message_chunk": {
        const text =
          update.content && typeof update.content === "object" && "text" in update.content
            ? String(update.content.text ?? "")
            : "";
        if (!text) break;
        if (this.currentBlock === "thinking") {
          this.emitStatus("think_end");
          this.currentBlock = null;
        }
        if (this.currentBlock !== "text") {
          this.currentBlock = "text";
          this.emitStatus("text_start");
        }
        this.assistantText += text;
        this.emitMsg({ type: "text_delta", text });
        break;
      }

      case "tool_call": {
        this.closeOpenBlock();
        const id = String(update.toolCallId ?? "");
        if (!id) break;
        const displayName = normalizeToolDisplayName(update.name, update.kind, update.title);
        const startName = formatToolStartName(
          update.name,
          update.kind,
          update.title,
          update.rawInput,
          update.locations,
        );
        const tracked: TrackedToolCall = {
          toolCallId: id,
          rawName: update.name,
          name: displayName,
          kind: update.kind,
          title: update.title,
          rawInput: update.rawInput,
          rawOutput: update.rawOutput,
          content: update.content,
          locations: update.locations,
          started: true,
          ended: false,
        };
        this.toolCalls.set(id, tracked);
        this.emitMsg({ type: "tool_start", name: startName, toolId: id });
        this.maybeEmitStepsProgress(tracked);
        if (update.status === "completed" || update.status === "failed") {
          this.finishTrackedTool(tracked);
        }
        break;
      }

      case "tool_call_update": {
        const id = String(update.toolCallId ?? "");
        if (!id) break;
        const existing = this.toolCalls.get(id);
        let tracked: TrackedToolCall;
        if (!existing) {
          this.closeOpenBlock();
          const displayName = normalizeToolDisplayName(update.name, update.kind, update.title);
          const startName = formatToolStartName(
            update.name,
            update.kind,
            update.title,
            update.rawInput,
            update.locations,
          );
          tracked = {
            toolCallId: id,
            rawName: update.name,
            name: displayName,
            kind: update.kind,
            title: update.title,
            rawInput: update.rawInput,
            rawOutput: update.rawOutput,
            content: update.content,
            locations: update.locations,
            started: true,
            ended: false,
          };
          this.toolCalls.set(id, tracked);
          this.emitMsg({ type: "tool_start", name: startName, toolId: id });
        } else {
          tracked = existing;
          if (update.name) {
            tracked.rawName = update.name;
            tracked.name = normalizeToolDisplayName(update.name, update.kind ?? tracked.kind, update.title ?? tracked.title);
          }
          if (update.kind !== undefined) tracked.kind = update.kind;
          if (update.title !== undefined) tracked.title = update.title;
          if (update.rawInput !== undefined) tracked.rawInput = update.rawInput;
          if (update.rawOutput !== undefined) tracked.rawOutput = update.rawOutput;
          if (update.content !== undefined) tracked.content = update.content;
          if (update.locations !== undefined) tracked.locations = update.locations;
        }
        if (update.rawInput !== undefined) {
          this.maybeEmitStepsProgress(tracked);
        }
        if (update.status === "completed" || update.status === "failed") {
          this.finishTrackedTool(tracked);
        }
        break;
      }

      case "plan":
      case "plan_update": {
        const entries = Array.isArray(update.entries) ? update.entries : [];
        if (entries.length === 0) break;
        const total = entries.length;
        const completed = entries.filter((e) => e.status === "completed").length;
        const active = entries.find((e) => e.status === "in_progress");
        const current = active
          ? active.content
          : completed === total
            ? "All done"
            : entries[0]?.content ?? "";
        this.emitMsg({ type: "task_progress", completed, total, current });
        break;
      }

      case "usage_update": {
        const used = typeof update.used === "number" ? update.used : undefined;
        if (used !== undefined && used > this.inputTokens) {
          this.inputTokens = used;
        }
        if (update.cost && typeof update.cost === "object" && typeof update.cost.amount === "number") {
          this.costUsd = update.cost.amount;
        }
        this.emitRunningStats();
        break;
      }

      case "config_option_update": {
        if (Array.isArray(update.configOptions)) {
          this.configOptions = update.configOptions;
        }
        break;
      }

      case "current_mode_update": {
        if (typeof update.currentModeId === "string") {
          if (this.modes) {
            this.modes.currentModeId = update.currentModeId;
          }
          const modeOpt = findConfigOption(this.configOptions, "mode");
          if (modeOpt) modeOpt.currentValue = update.currentModeId;
        }
        break;
      }

      case "session_info_update": {
        if (typeof update.title === "string" && update.title.trim()) {
          this.title = update.title.trim();
          if (this.sessionId) {
            this.onTitleChange?.(this.sessionId, this.title);
          }
        }
        if (typeof update.updatedAt === "string" && update.updatedAt) {
          this.updatedAt = update.updatedAt;
        }
        break;
      }

      case "notice": {
        const message = typeof update.message === "string" ? update.message : "";
        const title = typeof update.title === "string" && update.title ? update.title : "Notice";
        if (message) {
          this.emitMsg({ type: "notification", title, message });
        }
        break;
      }

      default:
        break;
    }
  }

  async handlePermissionRequest(
    req: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    this.closeOpenBlock();

    const tc = req.toolCall;
    const tracked = tc?.toolCallId ? this.toolCalls.get(String(tc.toolCallId)) : undefined;
    const rawName = tc?.name ?? tracked?.rawName ?? tracked?.name;
    const kind = tc?.kind ?? tracked?.kind;
    const title = tc?.title ?? tracked?.title;
    const rawInput = tc?.rawInput ?? tracked?.rawInput;
    const locations = tc?.locations ?? tracked?.locations;

    if (tracked) {
      if (tc?.rawInput !== undefined && tracked.rawInput === undefined) tracked.rawInput = tc.rawInput;
      if (tc?.locations !== undefined && tracked.locations === undefined) tracked.locations = tc.locations;
    }

    const toolName = normalizeToolDisplayName(rawName, kind, title);
    const description = summarizeAgyToolCall(rawName, kind, title, rawInput, locations);
    const detail = detailFromToolCall(title, rawInput, locations);
    const toolUseId = String(tc?.toolCallId ?? `perm-${Date.now()}`);

    const { wireOptions, optionByKey } = mapPermissionOptions(req.options);

    this.emitMsg({
      type: "permission_request",
      toolName,
      description,
      detail,
      toolUseId,
      options: wireOptions,
    });

    const decision = await new Promise<ProviderDecision | "cancelled">((resolve) => {
      const entry: PendingPermission = {
        toolName,
        summary: description,
        optionByKey,
        resolve: (val) => {
          clearTimeout(entry.timer);
          const idx = this.pendingPermissions.indexOf(entry);
          if (idx !== -1) this.pendingPermissions.splice(idx, 1);
          resolve(val);
        },
        timer: setTimeout(() => entry.resolve("deny"), this.permissionTimeoutMs),
      };
      this.pendingPermissions.push(entry);
    });

    const resultDecision =
      decision === "allowAlways" ? "always" : decision === "allow" ? "allowed" : "denied";

    this.emitMsg({
      type: "permission_result",
      toolName,
      summary: description,
      decision: resultDecision,
    });

    if (decision === "cancelled") {
      return { outcome: { outcome: "cancelled" } };
    }

    const optionId =
      optionByKey.get(decision) ??
      (decision === "allowAlways" ? optionByKey.get("allow") : undefined);

    if (!optionId) {
      return { outcome: { outcome: "cancelled" } };
    }

    return { outcome: { outcome: "selected", optionId } };
  }

  async handleElicitationRequest(
    req: CreateElicitationRequest,
  ): Promise<CreateElicitationResponse> {
    this.closeOpenBlock();

    if (req.mode === "url") {
      const msg = req.url ? `${req.message}\n${req.url}` : req.message;
      this.emitInstantText(msg);
      return { action: "decline" };
    }

    const extracted = extractSelectableQuestion(req);
    if (!extracted) {
      // Freeform text prompt: Even App's question widget is option-tap only, so
      // render as assistant text and decline the modal so the user can answer in
      // their next voice/text prompt naturally.
      if (req.message) {
        this.emitInstantText(req.message);
      }
      return { action: "decline" };
    }

    const toolUseId = req.elicitationId || `elicit-${Date.now()}`;
    this.emitMsg({
      type: "user_question",
      questions: [
        {
          question: extracted.question,
          header: extracted.header,
          multiSelect: extracted.multiSelect,
          options: [
            ...extracted.options,
            { label: CANCEL_OPTION_LABEL, description: "Dismiss this question", preview: "" },
          ],
        },
      ],
      toolUseId,
    });

    const rawAnswer = await new Promise<string | null>((resolve) => {
      const entry: PendingQuestion = {
        promptText: extracted.question,
        fieldName: extracted.fieldName,
        multiSelect: extracted.multiSelect,
        valueByLabel: extracted.valueByLabel,
        resolve: (val) => {
          clearTimeout(entry.timer);
          const idx = this.pendingQuestions.indexOf(entry);
          if (idx !== -1) this.pendingQuestions.splice(idx, 1);
          resolve(val);
        },
        timer: setTimeout(() => entry.resolve(null), this.questionTimeoutMs),
      };
      this.pendingQuestions.push(entry);
    });

    if (rawAnswer === null) {
      this.emitMsg({ type: "question_answer", answers: { [extracted.question]: "(cancelled)" } });
      return { action: "cancel" };
    }

    const chosenLabels = extractAnswerValues(rawAnswer);
    if (chosenLabels.length === 0 || chosenLabels.includes(CANCEL_OPTION_LABEL)) {
      this.emitMsg({ type: "question_answer", answers: { [extracted.question]: "(cancelled)" } });
      return { action: "cancel" };
    }

    if (extracted.multiSelect) {
      const mapped = chosenLabels.map((lbl) => extracted.valueByLabel.get(lbl) ?? lbl);
      this.emitMsg({
        type: "question_answer",
        answers: { [extracted.question]: chosenLabels.join(", ") },
      });
      return {
        action: "accept",
        content: { [extracted.fieldName]: mapped },
      };
    }

    const label = chosenLabels[0];
    const mappedVal = extracted.valueByLabel.get(label) ?? label;
    this.emitMsg({
      type: "question_answer",
      answers: { [extracted.question]: label },
    });
    return {
      action: "accept",
      content: { [extracted.fieldName]: mappedVal },
    };
  }

  respondPermission(decision: ProviderDecision): boolean {
    const next = this.pendingPermissions[0];
    if (!next) return false;
    next.resolve(decision);
    return true;
  }

  respondQuestion(answer: string): boolean {
    const next = this.pendingQuestions[0];
    if (!next) return false;
    next.resolve(answer);
    return true;
  }

  interrupt(): void {
    this.promptQueue.length = 0;
    this.clearPendingPromptsAsCancelled();
    if (this.sessionId && this._busy) {
      void this.client.cancel({ sessionId: this.sessionId });
    }
  }

  private clearPendingPromptsAsCancelled(): void {
    while (this.pendingPermissions.length > 0) {
      this.pendingPermissions[0].resolve("cancelled");
    }
    while (this.pendingQuestions.length > 0) {
      this.pendingQuestions[0].resolve(null);
    }
  }

  private async handleCommand(cmd: ReturnType<typeof parseGlassesCommand>): Promise<void> {
    if (!cmd) return;

    const reply = (text: string) => {
      this.emitInstantText(text);
      this.emitMsg({
        type: "result",
        success: true,
        text,
        sessionId: this.sessionId ?? "",
        costUsd: this.costUsd,
        provider: this.wireProvider,
        turns: this.turns,
        durationMs: 0,
        inputTokens: this.inputTokens,
        outputTokens: this.outputTokens,
      });
      this.emitStatus("idle");
    };

    if (cmd.kind === "status") {
      const model = this.currentModelDisplay || "Default";
      const modeOpt = findConfigOption(this.configOptions, "mode");
      const mode = String(modeOpt?.currentValue ?? this.modes?.currentModeId ?? "default");
      const tier = this.tierName ? `\nTier: ${this.tierName}` : "";
      return reply(`Session: ${this.sessionId?.slice(0, 8) || "new"}\nModel: ${model}\nMode: ${mode}${tier}`);
    }

    if (cmd.kind === "model") {
      const opt = findConfigOption(this.configOptions, "model");
      const values = opt?.options ?? [];
      if (!cmd.arg) {
        if (values.length === 0) return reply(`Current model: ${this.currentModelDisplay || "Default"}`);
        const lines = values.map((v, i) => {
          const mark = opt?.currentValue === v.value ? " (active)" : "";
          return `${i + 1}. ${v.name}${mark}`;
        });
        return reply(`Models (say "switch model to <name>"):\n${lines.join("\n")}`);
      }
      if (!opt || values.length === 0) {
        return reply("Model switching is not exposed by this session.");
      }
      const picked = matchConfigOptionValue(values, cmd.arg);
      if (!picked) {
        return reply(`No model matches "${cmd.arg}". Available:\n${values.map((v) => `• ${v.name}`).join("\n")}`);
      }
      const res = await this.client.setConfigOption({
        sessionId: this.sessionId!,
        configId: opt.id,
        value: picked.value,
      });
      if (Array.isArray(res.configOptions)) this.configOptions = res.configOptions;
      else opt.currentValue = picked.value;
      return reply(`✓ Model: ${picked.name}`);
    }

    if (cmd.kind === "effort") {
      const opt = findConfigOption(this.configOptions, "thought_level");
      const values = opt?.options ?? [];
      if (!cmd.arg) {
        if (values.length === 0) return reply("Thinking effort control is unavailable.");
        const lines = values.map((v) => `${opt?.currentValue === v.value ? "• " : "  "}${v.name} (${v.value})`);
        return reply(`Thinking level:\n${lines.join("\n")}`);
      }
      if (!opt || values.length === 0) {
        return reply("Thinking effort control is unavailable.");
      }
      const picked = matchConfigOptionValue(values, cmd.arg);
      if (!picked) {
        return reply(`Unknown effort "${cmd.arg}". Options: ${values.map((v) => v.name).join(", ")}`);
      }
      const res = await this.client.setConfigOption({
        sessionId: this.sessionId!,
        configId: opt.id,
        value: picked.value,
      });
      if (Array.isArray(res.configOptions)) this.configOptions = res.configOptions;
      else opt.currentValue = picked.value;
      return reply(`✓ Thinking level: ${picked.name}`);
    }

    if (cmd.kind === "mode") {
      const opt = findConfigOption(this.configOptions, "mode");
      const values =
        opt?.options ??
        this.modes?.availableModes.map((m) => ({ value: m.id, name: m.name, description: m.description })) ??
        [];
      if (!cmd.arg) {
        if (values.length === 0) return reply("Mode switching is unavailable.");
        const current = String(opt?.currentValue ?? this.modes?.currentModeId ?? "");
        const lines = values.map((v) => `${current === v.value ? "• " : "  "}${v.name} (${v.value})`);
        return reply(`Modes:\n${lines.join("\n")}`);
      }
      const picked = matchConfigOptionValue(values, cmd.arg);
      if (!picked) {
        return reply(`Unknown mode "${cmd.arg}". Options: ${values.map((v) => v.value).join(", ")}`);
      }
      if (opt) {
        const res = await this.client.setConfigOption({
          sessionId: this.sessionId!,
          configId: opt.id,
          value: picked.value,
        });
        if (Array.isArray(res.configOptions)) this.configOptions = res.configOptions;
        else opt.currentValue = picked.value;
      } else {
        await this.client.setMode({ sessionId: this.sessionId!, modeId: picked.value });
        if (this.modes) this.modes.currentModeId = picked.value;
      }
      return reply(`✓ Mode: ${picked.name}`);
    }
  }

  private handleReplayUpdate(update: SessionUpdate): void {
    if (update.sessionUpdate === "user_message_chunk") {
      const text =
        update.content && typeof update.content === "object" && "text" in update.content
          ? String(update.content.text ?? "")
          : "";
      if (this.replayAssistantBuf.trim()) {
        this.pushHistory("assistant", this.replayAssistantBuf.trim());
        this.replayAssistantBuf = "";
      }
      this.replayUserBuf += text;
    } else if (update.sessionUpdate === "agent_message_chunk") {
      const text =
        update.content && typeof update.content === "object" && "text" in update.content
          ? String(update.content.text ?? "")
          : "";
      if (this.replayUserBuf.trim()) {
        this.pushHistory("user", this.replayUserBuf.trim());
        this.replayUserBuf = "";
      }
      this.replayAssistantBuf += text;
    } else if (update.sessionUpdate === "session_info_update" && typeof update.title === "string") {
      this.title = update.title;
    } else if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
      this.configOptions = update.configOptions;
    }
  }

  private flushReplayBuffers(): void {
    if (this.replayUserBuf.trim()) {
      this.pushHistory("user", this.replayUserBuf.trim());
      this.replayUserBuf = "";
    }
    if (this.replayAssistantBuf.trim()) {
      this.pushHistory("assistant", this.replayAssistantBuf.trim());
      this.replayAssistantBuf = "";
    }
  }

  private maybeEmitStepsProgress(tracked: TrackedToolCall): void {
    if (tracked.name !== "Steps") return;
    if (!tracked.rawInput || typeof tracked.rawInput !== "object" || Array.isArray(tracked.rawInput)) return;
    const steps = (tracked.rawInput as Record<string, unknown>).steps;
    if (!Array.isArray(steps) || steps.length === 0) return;

    const total = steps.length;
    let completed = 0;
    let current = "";
    for (const s of steps) {
      if (!s || typeof s !== "object") continue;
      const rec = s as Record<string, unknown>;
      if (rec.status === "done") completed += 1;
      if (!current && rec.status === "in_progress" && typeof rec.title === "string") {
        current = rec.title.trim();
      }
    }
    if (!current) {
      const firstTitle =
        steps[0] && typeof steps[0] === "object" && typeof (steps[0] as Record<string, unknown>).title === "string"
          ? String((steps[0] as Record<string, unknown>).title).trim()
          : "";
      current = completed === total ? "All done" : firstTitle;
    }
    this.emitMsg({ type: "task_progress", completed, total, current });
  }

  private finishTrackedTool(tracked: TrackedToolCall): void {
    if (tracked.ended) return;
    tracked.ended = true;
    const summary = summarizeAgyToolCall(
      tracked.rawName ?? tracked.name,
      tracked.kind,
      tracked.title,
      tracked.rawInput,
      tracked.locations,
    );
    const output = stringifyToolOutput(tracked.content, tracked.rawOutput);
    this.emitMsg({
      type: "tool_end",
      name: tracked.name,
      toolId: tracked.toolCallId,
      summary,
      detail: {
        input: tracked.rawInput ?? (tracked.title ? { title: tracked.title } : undefined),
        output,
      },
    });
  }

  private closeOpenBlock(): void {
    if (this.currentBlock === "thinking") {
      this.emitStatus("think_end");
      this.currentBlock = null;
    } else if (this.currentBlock === "text") {
      this.emitStatus("text_end");
      this.currentBlock = null;
    }
  }

  private emitInstantText(text: string): void {
    this.emitStatus("text_start");
    this.emitMsg({ type: "text_delta", text });
    this.emitStatus("text_end");
  }

  private emitStatus(state: SessionState): void {
    this.emitMsg({
      type: "status",
      state,
      sessionId: this.sessionId,
      provider: this.wireProvider,
    });
  }

  private emitRunningStats(): void {
    if (!this._busy) {
      this.stopStatsTimer();
      return;
    }
    this.emitMsg({
      type: "running_stats",
      durationMs: this.turnStartMs ? Date.now() - this.turnStartMs : 0,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
    });
  }

  private stopStatsTimer(): void {
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
  }

  private pushHistory(role: string, text: string): void {
    this.history.push({ role, text });
    if (this.history.length > MAX_HISTORY_STORED) {
      this.history.splice(0, this.history.length - MAX_HISTORY_STORED);
    }
  }

  private emitMsg(msg: Parameters<Emit>[1]): void {
    if (!this.sessionId) return;
    this.emit(this.sessionId, msg);
  }
}

function mapPermissionOptions(acpOptions: PermissionOption[] = []): {
  wireOptions: Array<{ text: string; key: string }>;
  optionByKey: Map<ProviderDecision, string>;
} {
  const optionByKey = new Map<ProviderDecision, string>();
  const wireOptions: Array<{ text: string; key: string }> = [];

  const allowOnce = acpOptions.find((o) => o.kind === "allow_once");
  const allowAlways = acpOptions.find((o) => o.kind === "allow_always");
  const rejectOnce = acpOptions.find((o) => o.kind === "reject_once" || o.kind === "reject_always");

  if (allowOnce) {
    optionByKey.set("allow", allowOnce.optionId);
    wireOptions.push({ text: allowOnce.name || "Yes", key: "allow" });
  }
  if (allowAlways) {
    optionByKey.set("allowAlways", allowAlways.optionId);
    wireOptions.push({ text: allowAlways.name || "Yes, always", key: "allowAlways" });
  }
  if (rejectOnce) {
    optionByKey.set("deny", rejectOnce.optionId);
    wireOptions.push({ text: rejectOnce.name || "No", key: "deny" });
  }

  if (wireOptions.length === 0) {
    wireOptions.push({ text: "Yes", key: "allow" }, { text: "No", key: "deny" });
  }

  return { wireOptions, optionByKey };
}

function extractSelectableQuestion(req: CreateElicitationRequest): {
  question: string;
  header: string;
  fieldName: string;
  multiSelect: boolean;
  options: Array<{ label: string; description: string; preview: string }>;
  valueByLabel: Map<string, unknown>;
} | null {
  const props = req.requestedSchema?.properties;
  if (!props || typeof props !== "object") return null;

  for (const [fieldName, schema] of Object.entries(props)) {
    if (!schema || typeof schema !== "object") continue;
    const extracted = extractOptionsFromProperty(schema);
    if (extracted && extracted.options.length > 0) {
      return {
        question: req.message || schema.title || schema.description || fieldName,
        header: schema.title || fieldName,
        fieldName,
        multiSelect: extracted.multiSelect,
        options: extracted.options,
        valueByLabel: extracted.valueByLabel,
      };
    }
  }
  return null;
}

function extractOptionsFromProperty(schema: ElicitationPropertySchema): {
  multiSelect: boolean;
  options: Array<{ label: string; description: string; preview: string }>;
  valueByLabel: Map<string, unknown>;
} | null {
  const valueByLabel = new Map<string, unknown>();
  const options: Array<{ label: string; description: string; preview: string }> = [];

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    for (const item of schema.oneOf) {
      const label = String(item.title ?? item.const ?? "");
      if (!label) continue;
      valueByLabel.set(label, item.const ?? label);
      options.push({ label, description: String(item.description ?? ""), preview: "" });
    }
    return { multiSelect: false, options, valueByLabel };
  }

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    schema.enum.forEach((val, idx) => {
      const label = String(schema.enumNames?.[idx] ?? val);
      valueByLabel.set(label, val);
      options.push({ label, description: "", preview: "" });
    });
    return { multiSelect: false, options, valueByLabel };
  }

  if (schema.type === "array" && schema.items) {
    const items = schema.items;
    const choices = items.oneOf ?? items.anyOf;
    if (Array.isArray(choices) && choices.length > 0) {
      for (const item of choices) {
        const label = String(item.title ?? item.const ?? "");
        if (!label) continue;
        valueByLabel.set(label, item.const ?? label);
        options.push({ label, description: "", preview: "" });
      }
      return { multiSelect: true, options, valueByLabel };
    }
    if (Array.isArray(items.enum) && items.enum.length > 0) {
      for (const val of items.enum) {
        const label = String(val);
        valueByLabel.set(label, val);
        options.push({ label, description: "", preview: "" });
      }
      return { multiSelect: true, options, valueByLabel };
    }
  }

  return null;
}

export function extractAnswerValues(answer: string): string[] {
  const trimmed = (answer ?? "").trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.map((v) => String(v).trim()).filter(Boolean);
      }
      if (parsed && typeof parsed === "object") {
        return Object.values(parsed as Record<string, unknown>)
          .flatMap((v) => (Array.isArray(v) ? v : [v]))
          .map((v) => String(v).trim())
          .filter(Boolean);
      }
    } catch {
      // fall through
    }
  }
  return [trimmed];
}
