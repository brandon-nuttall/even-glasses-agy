import type { ToolCallContent, ToolCallLocation, ToolKind } from "../acp/types.js";

export const MAX_SUMMARY_LENGTH = 160;
const MAX_DETAIL_LENGTH = 600;

function oneLine(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value).replace(/\s+/g, " ").trim();
}

/**
 * Truncate text to at most `max` characters (including the trailing `...`),
 * preferring a clean word boundary rather than cutting mid-word.
 */
export function truncateText(value: unknown, max: number): string {
  const text = oneLine(value);
  if (!text) return "";
  if (max <= 0) return "";
  if (text.length <= max) return text;
  if (max <= 3) return ".".repeat(max);

  const budget = max - 3;
  const slice = text.slice(0, budget);
  const lastSpace = slice.lastIndexOf(" ");

  // Use a word boundary if it retains at least 60% of the available budget.
  const cut =
    lastSpace >= Math.floor(budget * 0.6)
      ? slice.slice(0, lastSpace)
      : slice;

  const cleaned = cut.replace(/[\s,;:–—-]+$/, "") || slice.trimEnd();
  return `${cleaned}...`;
}

function withPrefix(prefix: string, body: string, max = MAX_SUMMARY_LENGTH): string {
  const cleanBody = oneLine(body);
  if (!cleanBody) return truncateText(prefix.replace(/[:\s]+$/, ""), max);
  const combined = `${prefix}${cleanBody}`;
  return truncateText(combined, max);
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
      return truncateText(title, 32) || "Tool";
  }
}

function isBoilerplateScriptLine(line: string): boolean {
  if (!line) return true;
  if (line.startsWith("#")) return true;
  if (/^(?:import|from)\s+/.test(line)) return true;
  if (/^(?:def\s+run\b|for\s+\w+\s+in\s*\[|try:|finally:|else:)/.test(line)) return true;
  if (/^[\]\)\}]+[,:]?$/.test(line)) return true;
  return false;
}

function extractWorkflowScriptHeadline(script: string): string {
  const lines = script.split(/\r?\n/).map((l) => l.trim());
  for (const line of lines) {
    if (!isBoilerplateScriptLine(line)) {
      return line;
    }
  }
  for (const line of lines) {
    if (line && !line.startsWith("#") && !/^(?:import|from)\s+/.test(line)) {
      return line;
    }
  }
  return oneLine(script);
}

function extractWorkflowScriptBody(script: string, maxChars: number): string {
  const meaningful: string[] = [];
  for (const rawLine of script.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^(?:import|from)\s+/.test(trimmed)) continue;
    meaningful.push(rawLine.trimEnd());
  }
  const source = meaningful.length > 0 ? meaningful : script.split(/\r?\n/).filter((l) => l.trim());
  const out: string[] = [];
  let len = 0;

  for (const line of source) {
    const nextLen = len + (out.length > 0 ? 1 : 0) + line.length;
    if (nextLen > maxChars) {
      if (out.length === 0) {
        out.push(truncateText(line, maxChars));
      } else {
        out.push("...");
      }
      break;
    }
    out.push(line);
    len = nextLen;
  }

  return out.join("\n");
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
 * like `run_workflow` immediately show what they are doing on the glasses HUD,
 * capped at `MAX_SUMMARY_LENGTH` (160 chars).
 */
export function formatToolStartName(
  name?: string | null,
  kind?: ToolKind | null,
  title?: string | null,
  rawInput?: unknown,
  locations?: ToolCallLocation[] | null,
): string {
  const displayName = normalizeToolDisplayName(name, kind, title);
  if (
    displayName === "Workflow" ||
    displayName === "Steps" ||
    displayName === "Task" ||
    displayName === "Schedule"
  ) {
    return summarizeAgyToolCall(name, kind, title, rawInput, locations);
  }
  return truncateText(displayName, MAX_SUMMARY_LENGTH) || "Tool";
}

/**
 * Summarize an Antigravity ACP tool call into a concise, word-boundary-trimmed
 * single-line label (always <= 160 characters) optimized for the Even App and
 * G2 HUD.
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
      if (desc) return withPrefix("Workflow: ", desc);
      const scriptPath = pickString(input, "ScriptPath", "script_path");
      if (scriptPath) return withPrefix("Workflow ", baseFileName(scriptPath));
      const script = pickString(input, "Script", "script");
      if (script) {
        const headline = extractWorkflowScriptHeadline(script);
        if (headline) return withPrefix("Workflow: ", headline);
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
          return withPrefix(`Steps (${done}/${total}): `, activeTitle);
        }
        return done === total ? `Steps (${done}/${total}): All done` : `Steps (${done}/${total})`;
      }
      break;
    }
    case "Task": {
      const action = pickString(input, "Action", "action");
      const taskId = pickString(input, "TaskId", "task_id");
      if (action && taskId) return withPrefix(`Task ${action} `, taskId);
      if (action) return truncateText(`Task ${action}`, MAX_SUMMARY_LENGTH);
      break;
    }
    case "Schedule": {
      const prompt = pickString(input, "Prompt", "prompt");
      if (prompt) return withPrefix("Schedule: ", prompt);
      break;
    }
    case "Bash": {
      const cmd = pickString(input, "CommandLine", "command", "cmd", "toolSummary");
      if (cmd) return withPrefix("Bash ", cmd);
      break;
    }
    case "Read": {
      if (file) {
        const start = pickNumber(input, "StartLine", "start_line", "offset");
        const end = pickNumber(input, "EndLine", "end_line");
        const limit = pickNumber(input, "limit");
        if (start !== undefined && end !== undefined) {
          return truncateText(`Read ${file} (lines ${start}-${end})`, MAX_SUMMARY_LENGTH);
        }
        if (start !== undefined && limit !== undefined) {
          return truncateText(`Read ${file} (lines ${start}-${start + limit})`, MAX_SUMMARY_LENGTH);
        }
        return truncateText(`Read ${file}`, MAX_SUMMARY_LENGTH);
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
          if (delta > 0) return truncateText(`Edit ${file} +${delta} lines`, MAX_SUMMARY_LENGTH);
          if (delta < 0) return truncateText(`Edit ${file} ${delta} lines`, MAX_SUMMARY_LENGTH);
          return truncateText(`Edit ${file} ~${added} lines`, MAX_SUMMARY_LENGTH);
        }
        return truncateText(`Edit ${file}`, MAX_SUMMARY_LENGTH);
      }
      break;
    }
    case "Write": {
      if (file) {
        const content = pickString(input, "Content", "CodeContent", "content");
        if (content) {
          const lines = content.split("\n").length;
          return truncateText(`Write ${file} (${lines} lines)`, MAX_SUMMARY_LENGTH);
        }
        return truncateText(`Write ${file}`, MAX_SUMMARY_LENGTH);
      }
      break;
    }
    case "Grep": {
      const pattern = pickString(input, "Query", "pattern", "query");
      if (pattern) return truncateText(`Grep "${truncateText(pattern, MAX_SUMMARY_LENGTH - 8)}"`, MAX_SUMMARY_LENGTH);
      break;
    }
    case "Glob": {
      const pattern = pickString(input, "Pattern", "pattern");
      if (pattern) return withPrefix("Glob ", pattern);
      break;
    }
    case "WebSearch": {
      const query = pickString(input, "query", "Query");
      if (query) return truncateText(`Search "${truncateText(query, MAX_SUMMARY_LENGTH - 10)}"`, MAX_SUMMARY_LENGTH);
      break;
    }
    case "WebFetch": {
      const url = pickString(input, "Url", "url");
      if (url) return withPrefix("Fetch ", url);
      break;
    }
    case "Agent": {
      const role = pickString(input, "Role", "description", "TypeName");
      if (role) return withPrefix("Agent ", role);
      break;
    }
    default:
      break;
  }

  const cleanTitle = oneLine(title);
  if (cleanTitle && !isRedundantRunTitle(cleanTitle, name, displayName)) {
    if (cleanTitle.toLowerCase().startsWith(displayName.toLowerCase())) {
      return truncateText(cleanTitle, MAX_SUMMARY_LENGTH);
    }
    return withPrefix(`${displayName}: `, cleanTitle);
  }
  if (file) return withPrefix(`${displayName} `, file);
  return truncateText(displayName, MAX_SUMMARY_LENGTH);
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
    const sections: string[] = [];
    if (workflowDesc) sections.push(workflowDesc);
    const cwd = pickString(input, "Cwd", "cwd");
    if (cwd) sections.push(`cwd: ${cwd}`);
    if (workflowScriptPath) {
      sections.push(`script: ${workflowScriptPath}`);
    } else if (workflowScript) {
      const used = sections.join("\n").length;
      const remaining = Math.max(120, MAX_DETAIL_LENGTH - used - 2);
      const body = extractWorkflowScriptBody(workflowScript, remaining);
      if (body) sections.push(body);
    }
    const joined = sections.join("\n");
    return joined.length > MAX_DETAIL_LENGTH
      ? `${joined.slice(0, MAX_DETAIL_LENGTH - 3).trimEnd()}...`
      : joined;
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
    return candidate.length > MAX_DETAIL_LENGTH
      ? `${candidate.slice(0, MAX_DETAIL_LENGTH - 3).trimEnd()}...`
      : candidate;
  }
  if (locations?.[0]?.path) {
    const loc = locations[0];
    return loc.line ? `${loc.path}:${loc.line}` : loc.path;
  }
  const cleanTitle = oneLine(title);
  return cleanTitle.length > MAX_DETAIL_LENGTH
    ? `${cleanTitle.slice(0, MAX_DETAIL_LENGTH - 3).trimEnd()}...`
    : cleanTitle;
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
