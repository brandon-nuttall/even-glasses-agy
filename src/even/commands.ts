import type { AcpConfigOptionValue, SessionConfigOption } from "../acp/types.js";

export type GlassesCommand =
  | { kind: "model"; arg: string }
  | { kind: "effort"; arg: string }
  | { kind: "mode"; arg: string }
  | { kind: "status" };

const QUESTION_WORDS =
  /^(?:are|is|was|do|does|did|can|could|would|should|will|of|for|that|this|the|a|an|in|on|with|about|you|your|we|i|name|names|question|questions|context|info|information)\b/i;

/**
 * Parse slash or spoken voice commands sent from the Even G2 glasses so users
 * can inspect status or switch model / thinking effort / permission mode
 * without needing a desktop keyboard.
 */
export function parseGlassesCommand(text: string): GlassesCommand | null {
  const trimmed = text.trim().replace(/[.?!]+$/, "");
  if (!trimmed) return null;

  // /status
  if (/^\/status$/i.test(trimmed)) {
    return { kind: "status" };
  }

  // /model [arg] or /models [arg]
  let m = trimmed.match(/^\/models?(?:\s+(.*))?$/i);
  if (m) {
    return { kind: "model", arg: (m[1] ?? "").trim() };
  }

  // Spoken model switching: "switch model to claude", "use model neon", "model"
  m = trimmed.match(
    /^(?:please\s+)?(?:switch|change|set|use|pick|select)\s+(?:the\s+)?models?\b(?:\s+(?:to|=)\s*)?(.*)$/i,
  );
  if (m) {
    return { kind: "model", arg: (m[1] ?? "").trim() };
  }
  m = trimmed.match(/^models?\s+(?:to\s+)?(.+)$/i);
  if (m && !QUESTION_WORDS.test(m[1].trim())) {
    return { kind: "model", arg: m[1].trim() };
  }
  if (/^models?$/i.test(trimmed)) {
    return { kind: "model", arg: "" };
  }

  // /effort [arg] or /thinking [arg]
  m = trimmed.match(/^\/(?:effort|thinking)(?:\s+(.*))?$/i);
  if (m) {
    return { kind: "effort", arg: (m[1] ?? "").trim() };
  }
  m = trimmed.match(
    /^(?:please\s+)?(?:switch|change|set|use)\s+(?:the\s+)?(?:thinking|effort)(?:\s+level)?\b(?:\s+(?:to|=)\s*)?(.*)$/i,
  );
  if (m) {
    return { kind: "effort", arg: (m[1] ?? "").trim() };
  }

  // /mode [arg]
  m = trimmed.match(/^\/mode(?:\s+(.*))?$/i);
  if (m) {
    return { kind: "mode", arg: (m[1] ?? "").trim() };
  }
  m = trimmed.match(
    /^(?:please\s+)?(?:switch|change|set|use)\s+(?:the\s+)?mode\b(?:\s+(?:to|=)\s*)?(.*)$/i,
  );
  if (m) {
    return { kind: "mode", arg: (m[1] ?? "").trim() };
  }

  return null;
}

function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => i);
  for (let j = 1; j <= b.length; j++) {
    let prev = dp[0];
    dp[0] = j;
    for (let i = 1; i <= a.length; i++) {
      const tmp = dp[i];
      dp[i] = Math.min(
        dp[i] + 1,
        dp[i - 1] + 1,
        prev + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      prev = tmp;
    }
  }
  return dp[a.length];
}

function closeEnough(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a.length < 3 || b.length < 3) return false;
  return levenshtein(a, b) <= 1;
}

export function matchConfigOptionValue(
  options: AcpConfigOptionValue[],
  pattern: string,
): AcpConfigOptionValue | undefined {
  const p = pattern.trim().toLowerCase();
  if (!p || options.length === 0) return undefined;

  const exact =
    options.find((o) => o.value.toLowerCase() === p) ??
    options.find((o) => o.name.toLowerCase() === p) ??
    options.find((o) => o.value.toLowerCase().includes(p)) ??
    options.find((o) => o.name.toLowerCase().includes(p));
  if (exact) return exact;

  const tokens = p.split(/[\s/._-]+/).filter((t) => t.length >= 2);
  if (tokens.length === 0) return undefined;

  let best: AcpConfigOptionValue | undefined;
  let bestScore = 0;

  for (const opt of options) {
    const hay = `${opt.name} ${opt.value}`.toLowerCase();
    const hayTokens = hay.split(/[\s/._()-]+/).filter(Boolean);
    let score = 0;
    for (const tok of tokens) {
      if (hay.includes(tok)) {
        score += 1;
      } else if (hayTokens.some((h) => closeEnough(tok, h))) {
        score += 0.8;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      best = opt;
    }
  }

  return bestScore >= 1 ? best : undefined;
}

export function findConfigOption(
  configOptions: SessionConfigOption[],
  idOrCategory: string,
): SessionConfigOption | undefined {
  return configOptions.find(
    (opt) => opt.id === idOrCategory || opt.category === idOrCategory,
  );
}
