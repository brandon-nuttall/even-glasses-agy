import type { ToolCallContent, ToolCallLocation, ToolKind } from "../acp/types.js";

function oneLine(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value).replace(/\s+/g, " ").trim();
}

export function truncateText(value: unknown, max: number): string {
  const text = oneLine(value);
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

export function baseFileName(filePath?: string | null): string {
  if (!filePath) return "file";
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function pickString(input: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const val = input[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return "";
}

function pickNumber(input: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const val = input[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      return val;
    }
  }
  return undefined;
}

export function normalizeToolDisplayName(
  name?: string | null,
  kind?: ToolKind | null,
  title?: string | null,
): string {
  const raw = (name || "").trim();
  if (raw) {
    switch (raw.toLowerCase()) {
      case "run_command":
      case "command_status":
        return "Bash";
      case "view_file":
      case "read_file":
      case "view_file_outline":
      case "view_code_item":
        return "Read";
      case "edit_file":
      case "replace_file_content":
      case "multi_replace_file_content":
        return "Edit";
      case "write_file":
      case "write_to_file":
        return "Write";
      case "grep_search":
      case "grep":
        return "Grep";
      case "find_by_name":
      case "glob":
        return "Glob";
      case "list_dir":
        return "List";
      case "search_web":
        return "WebSearch";
      case "read_url_content":
        return "WebFetch";
      case "invoke_subagent":
      case "define_subagent":
      case "manage_subagents":
        return "Agent";
      case "run_workflow":
        return "Workflow";
      case "update_steps":
        return "Steps";
      case "manage_task":
        return "Task";
      case "schedule":
        return "Schedule";
      default:
        return raw;
    }
  }

  switch (kind) {
    case "execute":
      return "Bash";
    case "read":
      return "Read";
    case "edit":
      return "Edit";
    case "delete":
      return "Delete";
    case "move":
      return "Move";
    case "search":
      return "Search";
    case "fetch":
      return "Fetch";
    case "think":
      return "Think";
    case "switch_mode":
      return "Mode";
    default:
      return truncateText(title, 24) || "Tool";
  }
}

function extractWorkflowScriptPreview(script: string): string {
  const lines = script.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#")) continue;
    if (/^(?:import|from)\s+/.test(line)) continue;
    return line;
  }
  return oneLine(script);
}

function isRedundantRunTitle(title: string, rawName?: string | null, displayName?: string): boolean {
  const lower = title.toLowerCase();
  const candidates = [rawName?.trim().toLowerCase(), displayName?.trim().toLowerCase()].filter(
    (v): v is string => Boolean(v),
  );
  return candidates.some((c) => lower === c || lower === `run ${c}`);
}

/**
 * Format the label emitted on `tool_start` so long-running or composite tools
 * like `run_workflow` immediately show what they are doing on the glasses HUD.
 */
export function formatToolStartName(
  name?: string | null,
  kind?: ToolKind | null,
  title?: string | null,
  rawInput?: unknown,
  locations?: ToolCallLocation[] | null,
): string {
  const displayName = normalizeToolDisplayName(name, kind, title);
  if (displayName === "Workflow" || displayName === "Steps" || displayName === "Task" || displayName === "Schedule") {
    const summary = summarizeAgyToolCall(name, kind, title, rawInput, locations);
    return truncateText(summary, 48) || displayName;
  }
  return displayName;
}

/**
 * Summarize an Antigravity ACP tool call into a concise single-line label
 * optimized for the Even G2 576x288 HUD.
 */
export function summarizeAgyToolCall(
  name?: string | null,
  kind?: ToolKind | null,
  title?: string | null,
  rawInput?: unknown,
  locations?: ToolCallLocation[] | null,
): string {
  const input = asRecord(rawInput);
  const displayName = normalizeToolDisplayName(name, kind, title);
  const firstPath =
    pickString(input, "TargetFile", "file_path", "Path", "AbsolutePath", "path", "DirectoryPath", "SearchPath") ||
    locations?.[0]?.path ||
    "";
  const file = firstPath ? baseFileName(firstPath) : "";

  switch (displayName) {
    case "Workflow": {
      const desc = pickString(input, "Description", "description", "toolSummary");
      if (desc) return `Workflow: ${truncateText(desc, 48)}`;
      const scriptPath = pickString(input, "ScriptPath", "script_path");
      if (scriptPath) return `Workflow ${baseFileName(scriptPath)}`;
      const script = pickString(input, "Script", "script");
      if (script) {
        const preview = extractWorkflowScriptPreview(script);
        if (preview) return `Workflow: ${truncateText(preview, 48)}`;
      }
      break;
    }
    case "Steps": {
      const steps = Array.isArray(input.steps) ? input.steps : [];
      if (steps.length > 0) {
        const total = steps.length;
        const done = steps.filter(
          (s) => s && typeof s === "object" && (s as Record<string, unknown>).status === "done",
        ).length;
        const active = steps.find(
          (s) => s && typeof s === "object" && (s as Record<string, unknown>).status === "in_progress",
        ) as Record<string, unknown> | undefined;
        const activeTitle = typeof active?.title === "string" ? active.title.trim() : "";
        if (activeTitle) {
          return `Steps (${done}/${total}): ${truncateText(activeTitle, 40)}`;
        }
        return done === total ? `Steps (${done}/${total}): All done` : `Steps (${done}/${total})`;
      }
      break;
    }
    case "Task": {
      const action = pickString(input, "Action", "action");
      const taskId = pickString(input, "TaskId", "task_id");
      if (action && taskId) return `Task ${action} ${truncateText(taskId, 28)}`;
      if (action) return `Task ${action}`;
      break;
    }
    case "Schedule": {
      const prompt = pickString(input, "Prompt", "prompt");
      if (prompt) return `Schedule: ${truncateText(prompt, 44)}`;
      break;
    }
    case "Bash": {
      const cmd = pickString(input, "CommandLine", "command", "cmd", "toolSummary");
      if (cmd) return `Bash ${truncateText(cmd, 48)}`;
      break;
    }
    case "Read": {
      if (file) {
        const start = pickNumber(input, "StartLine", "start_line", "offset");
        const end = pickNumber(input, "EndLine", "end_line");
        const limit = pickNumber(input, "limit");
        if (start !== undefined && end !== undefined) {
          return `Read ${file} (lines ${start}-${end})`;
        }
        if (start !== undefined && limit !== undefined) {
          return `Read ${file} (lines ${start}-${start + limit})`;
        }
        return `Read ${file}`;
      }
      break;
    }
    case "Edit": {
      if (file) {
        const next = pickString(input, "Replacement", "ReplacementContent", "new_string");
        const prev = pickString(input, "Target", "TargetContent", "old_string");
        if (next || prev) {
          const added = next ? next.split("\n").length : 0;
          const removed = prev ? prev.split("\n").length : 0;
          const delta = added - removed;
          if (delta > 0) return `Edit ${file} +${delta} lines`;
          if (delta < 0) return `Edit ${file} ${delta} lines`;
          return `Edit ${file} ~${added} lines`;
        }
        return `Edit ${file}`;
      }
      break;
    }
    case "Write": {
      if (file) {
        const content = pickString(input, "Content", "CodeContent", "content");
        if (content) {
          const lines = content.split("\n").length;
          return `Write ${file} (${lines} lines)`;
        }
        return `Write ${file}`;
      }
      break;
    }
    case "Grep": {
      const pattern = pickString(input, "Query", "pattern", "query");
      if (pattern) return `Grep "${truncateText(pattern, 28)}"`;
      break;
    }
    case "Glob": {
      const pattern = pickString(input, "Pattern", "pattern");
      if (pattern) return `Glob ${truncateText(pattern, 36)}`;
      break;
    }
    case "WebSearch": {
      const query = pickString(input, "query", "Query");
      if (query) return `Search "${truncateText(query, 32)}"`;
      break;
    }
    case "WebFetch": {
      const url = pickString(input, "Url", "url");
      if (url) return `Fetch ${truncateText(url, 40)}`;
      break;
    }
    case "Agent": {
      const role = pickString(input, "Role", "description", "TypeName");
      if (role) return `Agent ${truncateText(role, 40)}`;
      break;
    }
    default:
      break;
  }

  const cleanTitle = oneLine(title);
  if (cleanTitle && !isRedundantRunTitle(cleanTitle, name, displayName)) {
    if (cleanTitle.toLowerCase().startsWith(displayName.toLowerCase())) {
      return truncateText(cleanTitle, 56);
    }
    return truncateText(`${displayName}: ${cleanTitle}`, 56);
  }
  if (file) return `${displayName} ${file}`;
  return displayName;
}

export function detailFromToolCall(
  title?: string | null,
  rawInput?: unknown,
  locations?: ToolCallLocation[] | null,
): string {
  const input = asRecord(rawInput);
  const workflowDesc = pickString(input, "Description", "description");
  const workflowScriptPath = pickString(input, "ScriptPath", "script_path");
  const workflowScript = pickString(input, "Script", "script");
  if (workflowDesc || workflowScriptPath || workflowScript) {
    const parts: string[] = [];
    if (workflowDesc) parts.push(workflowDesc);
    const cwd = pickString(input, "Cwd", "cwd");
    const cwdPrefix = cwd ? `[${baseFileName(cwd)}] ` : "";
    if (workflowScriptPath) {
      parts.push(`${cwdPrefix}${workflowScriptPath}`);
    } else if (workflowScript) {
      const preview = extractWorkflowScriptPreview(workflowScript);
      if (preview) parts.push(`${cwdPrefix}${preview}`);
    }
    const joined = parts.join(" — ");
    return joined.length > 220 ? `${joined.slice(0, 217)}...` : joined;
  }

  const candidate = pickString(
    input,
    "CommandLine",
    "command",
    "toolSummary",
    "TargetFile",
    "file_path",
    "Path",
    "AbsolutePath",
    "path",
    "Url",
    "url",
    "Query",
    "query",
    "Prompt",
    "prompt",
    "Content",
    "content",
  );
  if (candidate) {
    return candidate.length > 200 ? candidate.slice(0, 200) : candidate;
  }
  if (locations?.[0]?.path) {
    const loc = locations[0];
    return loc.line ? `${loc.path}:${loc.line}` : loc.path;
  }
  const cleanTitle = oneLine(title);
  return cleanTitle.length > 200 ? cleanTitle.slice(0, 200) : cleanTitle;
}

export function stringifyToolOutput(
  content?: ToolCallContent[] | null,
  rawOutput?: unknown,
): string | undefined {
  const parts: string[] = [];

  if (Array.isArray(content)) {
    for (const item of content) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "content" && typeof item.content?.text === "string" && item.content.text) {
        parts.push(item.content.text);
      } else if (item.type === "diff") {
        const path = item.path ? baseFileName(item.path) : "file";
        const oldLines = typeof item.oldText === "string" ? item.oldText.split("\n").length : 0;
        const newLines = typeof item.newText === "string" ? item.newText.split("\n").length : 0;
        parts.push(`Diff ${path} (-${oldLines}/+${newLines})`);
      } else if (typeof item.text === "string" && item.text) {
        parts.push(item.text);
      }
    }
  }

  if (parts.length > 0) {
    return parts.join("\n");
  }

  if (rawOutput === undefined || rawOutput === null) return undefined;
  if (typeof rawOutput === "string") return rawOutput || undefined;

  if (typeof rawOutput === "object" && !Array.isArray(rawOutput)) {
    const rec = rawOutput as Record<string, unknown>;
    if (typeof rec.stdout === "string" || typeof rec.stderr === "string") {
      const out = String(rec.stdout ?? "");
      const err = String(rec.stderr ?? "");
      const combined = err ? (out ? `${out}\n${err}` : err) : out;
      return combined || undefined;
    }
    if (typeof rec.output === "string") {
      return rec.output || undefined;
    }
    if (typeof rec.Output === "string") {
      return rec.Output || undefined;
    }
    if (typeof rec.result === "string") {
      return rec.result || undefined;
    }
    if (typeof rec.text === "string") {
      return rec.text || undefined;
    }
  }

  try {
    return JSON.stringify(rawOutput);
  } catch {
    return String(rawOutput);
  }
}
