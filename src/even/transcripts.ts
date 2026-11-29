import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HistoryItem, SessionSummary } from "./events.js";

function defaultCliRoot(geminiDir?: string): string {
  return join(geminiDir || join(homedir(), ".gemini"), "antigravity-cli");
}

function stripRequestEnvelope(text: string): string {
  return text
    .replace(/<\/?USER_REQUEST>/g, "")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .trim();
}

/**
 * Fallback discovery of recent workspace conversations from Antigravity CLI's
 * `~/.gemini/antigravity-cli/cache/last_conversations.json` when ACP session
 * listing is unavailable or empty.
 */
export function readCachedConversations(
  cwdFilter?: string,
  geminiDir?: string,
): SessionSummary[] {
  const cachePath = join(defaultCliRoot(geminiDir), "cache", "last_conversations.json");
  if (!existsSync(cachePath)) return [];

  let parsed: Record<string, string>;
  try {
    parsed = JSON.parse(readFileSync(cachePath, "utf8")) as Record<string, string>;
  } catch {
    return [];
  }

  const out: SessionSummary[] = [];
  for (const [cwd, sessionId] of Object.entries(parsed)) {
    if (!sessionId || typeof sessionId !== "string") continue;
    if (cwdFilter && cwd !== cwdFilter) continue;

    let timestamp = new Date(0).toISOString();
    const transcript = findTranscriptPath(sessionId, geminiDir);
    if (transcript) {
      try {
        timestamp = statSync(transcript).mtime.toISOString();
      } catch {
        // ignore
      }
    }

    out.push({
      id: sessionId,
      title: cwd.split(/[\\/]/).pop() || sessionId.slice(0, 8),
      timestamp,
      cwd,
      provider: "claude",
      status: null,
    });
  }

  return out;
}

export function findTranscriptPath(sessionId: string, geminiDir?: string): string | null {
  const root = join(defaultCliRoot(geminiDir), "brain", sessionId, ".system_generated", "logs", "transcript.jsonl");
  if (existsSync(root)) return root;
  const appRoot = join(geminiDir || join(homedir(), ".gemini"), "antigravity", "brain", sessionId, ".system_generated", "logs", "transcript.jsonl");
  if (existsSync(appRoot)) return appRoot;
  return null;
}

export function readLocalTranscriptHistory(
  sessionId: string,
  limit: number,
  geminiDir?: string,
): HistoryItem[] {
  const file = findTranscriptPath(sessionId, geminiDir);
  if (!file) return [];

  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return [];
  }

  const items: HistoryItem[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = typeof entry.type === "string" ? entry.type : "";
    const content = typeof entry.content === "string" ? entry.content : "";
    if (!content.trim()) continue;

    if (type === "USER_INPUT") {
      const cleaned = stripRequestEnvelope(content);
      if (cleaned) items.push({ role: "user", text: cleaned });
    } else if (type === "PLANNER_RESPONSE") {
      const cleaned = content.trim();
      if (cleaned) items.push({ role: "assistant", text: cleaned });
    }
  }

  const maxItems = Math.min(limit, 10);
  return items.slice(-maxItems);
}
