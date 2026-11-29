export type JsonRpcId = string | number;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId | null;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

export type AnyJsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export interface AcpImplementation {
  name: string;
  version: string;
  title?: string | null;
}

export interface AcpAuthMethod {
  id: string;
  name: string;
  description?: string | null;
}

export interface InitializeRequest {
  protocolVersion: number;
  clientInfo?: AcpImplementation | null;
  clientCapabilities?: Record<string, unknown>;
}

export interface InitializeResponse {
  protocolVersion: number;
  agentCapabilities?: Record<string, unknown>;
  agentInfo?: AcpImplementation | null;
  authMethods?: AcpAuthMethod[];
  _meta?: Record<string, unknown> | null;
}

export interface AcpModelInfo {
  modelId: string;
  name: string;
  description?: string | null;
}

export interface AcpModelsState {
  availableModels: AcpModelInfo[];
  currentModelId?: string | null;
}

export interface AcpModeInfo {
  id: string;
  name: string;
  description?: string | null;
}

export interface AcpModesState {
  currentModeId?: string | null;
  availableModes: AcpModeInfo[];
}

export interface AcpConfigOptionValue {
  value: string;
  name: string;
  description?: string | null;
}

export interface SessionConfigOption {
  id: string;
  name: string;
  description?: string | null;
  category?: string | null;
  type: "select" | "boolean" | string;
  currentValue?: string | boolean;
  options?: AcpConfigOptionValue[];
}

export interface AcpSessionMeta {
  antigravity?: {
    tier?: {
      id?: string;
      name?: string;
      upgradeUri?: string;
    };
  };
  [key: string]: unknown;
}

export interface NewSessionRequest {
  cwd: string;
  mcpServers: unknown[];
  additionalDirectories?: string[];
}

export interface NewSessionResponse {
  sessionId: string;
  models?: AcpModelsState | null;
  modes?: AcpModesState | null;
  configOptions?: SessionConfigOption[] | null;
  _meta?: AcpSessionMeta | null;
}

export interface LoadSessionRequest {
  sessionId: string;
  cwd: string;
  mcpServers: unknown[];
  additionalDirectories?: string[];
}

export interface ResumeSessionRequest {
  sessionId: string;
  cwd: string;
  mcpServers?: unknown[];
  additionalDirectories?: string[];
}

export interface CloseSessionRequest {
  sessionId: string;
}

export interface ListSessionsRequest {
  cwd?: string | null;
  cursor?: string | null;
}

export interface AcpSessionInfo {
  sessionId: string;
  cwd: string;
  title?: string | null;
  updatedAt?: string | null;
  _meta?: Record<string, unknown> | null;
}

export interface ListSessionsResponse {
  sessions: AcpSessionInfo[];
  nextCursor?: string | null;
}

export interface PromptContentBlock {
  type: "text";
  text: string;
}

export interface PromptRequest {
  sessionId: string;
  prompt: PromptContentBlock[];
}

export interface AcpUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
  [key: string]: unknown;
}

export interface PromptResponse {
  stopReason: string;
  usage?: AcpUsage | null;
}

export interface CancelNotification {
  sessionId: string;
}

export interface SetSessionConfigOptionRequest {
  sessionId: string;
  configId: string;
  value: string | boolean;
}

export interface SetSessionConfigOptionResponse {
  configOptions?: SessionConfigOption[] | null;
}

export interface SetSessionModeRequest {
  sessionId: string;
  modeId: string;
}

export type ToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "switch_mode"
  | "other"
  | string;

export type ToolCallStatus = "pending" | "in_progress" | "completed" | "failed" | string;

export interface ToolCallLocation {
  path: string;
  line?: number | null;
}

export interface ToolCallContent {
  type: "content" | "diff" | "terminal" | "session" | string;
  content?: {
    type?: string;
    text?: string;
  };
  path?: string;
  oldText?: string | null;
  newText?: string;
  terminalId?: string;
  text?: string;
}

export interface ToolCallUpdatePayload {
  toolCallId: string;
  title?: string | null;
  name?: string | null;
  kind?: ToolKind | null;
  status?: ToolCallStatus | null;
  content?: ToolCallContent[] | null;
  locations?: ToolCallLocation[] | null;
  rawInput?: unknown;
  rawOutput?: unknown;
}

export interface PlanEntry {
  content: string;
  status: string;
  priority?: string;
}

export interface AvailableCommand {
  name: string;
  description?: string;
}

export type SessionUpdate =
  | {
      sessionUpdate: "user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk";
      content?: { type?: string; text?: string };
    }
  | ({
      sessionUpdate: "tool_call" | "tool_call_update";
    } & ToolCallUpdatePayload)
  | {
      sessionUpdate: "plan" | "plan_update";
      entries?: PlanEntry[];
    }
  | {
      sessionUpdate: "plan_removed";
    }
  | {
      sessionUpdate: "available_commands_update";
      availableCommands?: AvailableCommand[];
    }
  | {
      sessionUpdate: "current_mode_update";
      currentModeId?: string;
    }
  | {
      sessionUpdate: "config_option_update";
      configOptions?: SessionConfigOption[];
    }
  | {
      sessionUpdate: "session_info_update";
      title?: string | null;
      updatedAt?: string | null;
    }
  | {
      sessionUpdate: "usage_update";
      used?: number;
      size?: number;
      cost?: { amount?: number; currency?: string } | null;
    }
  | {
      sessionUpdate: "notice";
      title?: string;
      message?: string;
      level?: string;
    };

export interface SessionUpdateNotification {
  sessionId: string;
  update: SessionUpdate;
}

export type PermissionOptionKind =
  | "allow_once"
  | "allow_always"
  | "reject_once"
  | "reject_always"
  | string;

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: PermissionOptionKind;
}

export interface RequestPermissionRequest {
  sessionId: string;
  toolCall: ToolCallUpdatePayload;
  options: PermissionOption[];
}

export interface RequestPermissionResponse {
  outcome:
    | { outcome: "selected"; optionId: string }
    | { outcome: "cancelled" };
}

export interface ElicitationPropertySchema {
  type?: string;
  title?: string;
  description?: string;
  enum?: unknown[];
  enumNames?: string[];
  oneOf?: Array<{ const?: unknown; title?: string; description?: string }>;
  items?: {
    type?: string;
    enum?: unknown[];
    oneOf?: Array<{ const?: unknown; title?: string }>;
    anyOf?: Array<{ const?: unknown; title?: string }>;
  };
  default?: unknown;
}

export interface ElicitationSchema {
  type?: string;
  properties?: Record<string, ElicitationPropertySchema>;
  required?: string[];
}

export interface CreateElicitationRequest {
  sessionId?: string;
  mode: "form" | "url" | string;
  message: string;
  requestedSchema?: ElicitationSchema;
  elicitationId?: string;
  url?: string;
}

export interface CreateElicitationResponse {
  action: "accept" | "decline" | "cancel" | string;
  content?: Record<string, unknown> | null;
}
