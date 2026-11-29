export type SessionState =
  | "busy"
  | "idle"
  | "awaiting"
  | "think_start"
  | "think_end"
  | "text_start"
  | "text_end";

export type WireProvider = "claude" | "codex";

export type EvenMessage =
  | {
      type: "status";
      state: SessionState;
      sessionId?: string;
      provider?: string;
    }
  | {
      type: "text_delta";
      text: string;
    }
  | {
      type: "tool_start";
      name: string;
      toolId: string;
    }
  | {
      type: "tool_end";
      name: string;
      toolId: string;
      summary: string;
      detail?: {
        input?: unknown;
        output?: string;
      };
    }
  | {
      type: "task_progress";
      completed: number;
      total: number;
      current: string;
    }
  | {
      type: "running_stats";
      durationMs: number;
      inputTokens: number;
      outputTokens: number;
    }
  | {
      type: "permission_request";
      toolName: string;
      description: string;
      detail: string;
      toolUseId: string;
      options: Array<{
        text: string;
        key: string;
      }>;
      suggestions?: unknown;
    }
  | {
      type: "permission_result";
      toolName: string;
      summary: string;
      decision: "allowed" | "always" | "denied";
    }
  | {
      type: "user_question";
      questions: Array<{
        question: string;
        header: string;
        multiSelect?: boolean;
        options: Array<{
          label: string;
          description: string;
          preview: string;
        }>;
      }>;
      toolUseId: string;
    }
  | {
      type: "question_answer";
      answers: Record<string, string>;
    }
  | {
      type: "user_prompt";
      text: string;
    }
  | {
      type: "notification";
      title: string;
      message: string;
    }
  | {
      type: "result";
      success: boolean;
      text: string;
      sessionId: string;
      costUsd: number;
      provider: string;
      turns: number;
      durationMs: number;
      inputTokens: number;
      outputTokens: number;
    }
  | {
      type: "error";
      message: string;
    };

export type Emit = (sessionId: string, msg: EvenMessage) => void;

export type ProviderDecision = "allow" | "allowAlways" | "deny";

export interface SessionSummary {
  id: string;
  title: string;
  timestamp: string;
  cwd: string;
  provider: string;
  status: SessionState | null;
}

export interface ProviderInfo {
  account: Record<string, string>;
  model: string;
  version: string;
  provider: string;
}

export interface HistoryItem {
  role: string;
  text: string;
}

export interface PromptResult {
  sessionId: string;
  provider: string;
}

export interface StatusResult {
  state: SessionState;
  provider: string;
}

export interface EvenProvider {
  listSessions(limit: number, cwd?: string): Promise<SessionSummary[]>;
  getSessionStatus(sessionId: string): Promise<SessionState>;
  getInfo(): Promise<ProviderInfo>;
  getHistory(sessionId: string, limit: number): Promise<HistoryItem[]>;
  prompt(sessionId: string | undefined, text: string, cwd?: string): Promise<PromptResult>;
  respondPermission(sessionId: string, decision: ProviderDecision): boolean | void;
  respondQuestion(sessionId: string, answer: string): boolean | void;
  interrupt(sessionId: string): void;
  getStatus(sessionId: string): StatusResult | null;
  close?: () => void;
}

export const REAL_PROVIDER = "agy";

/**
 * The Even phone app filters sessions by known provider names ("claude"/"codex").
 * Defaulting to "claude" on the wire ensures Antigravity sessions appear in the
 * Even App UI seamlessly while running `agy acp` underneath.
 */
export function resolveWireProvider(value?: string): WireProvider {
  return value === "codex" ? "codex" : "claude";
}
