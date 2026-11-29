import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { WireProvider } from "./even/events.js";

export const CONFIG_VERSION = 1;
export const DEFAULT_CONFIG_PATH = join(homedir(), ".even-terminal-agy", "config.json");

export type NetworkConfig =
  | { mode: "lan" }
  | { mode: "tailscale" }
  | { mode: "interface"; name: string };

export interface BridgeConfig {
  version: number;
  cwd: string;
  network: NetworkConfig;
  port: number;
  token: string;
  name?: string;
  wireProvider: WireProvider;
  allCwds: boolean;
  agyBin?: string;
  sandbox: boolean;
  dangerouslySkipPermissions: boolean;
  agent?: string;
}

export const CONFIG_KEYS = [
  "cwd",
  "network",
  "port",
  "token",
  "name",
  "wireProvider",
  "allCwds",
  "agyBin",
  "sandbox",
  "dangerouslySkipPermissions",
  "agent",
] as const;

export function resolveUserPath(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return join(homedir(), value.slice(2));
  }
  return isAbsolute(value) ? value : resolve(value);
}

export function resolveConfigPath(value?: string): string {
  return value ? resolveUserPath(value) : DEFAULT_CONFIG_PATH;
}

export function generateToken(): string {
  return randomBytes(16).toString("hex");
}

export function maskToken(token: string): string {
  if (token.length <= 8) return "(set)";
  return `${token.slice(0, 4)}...${token.slice(-4)}`;
}

export function createDefaultConfig(cwd = process.cwd()): BridgeConfig {
  return {
    version: CONFIG_VERSION,
    cwd: resolveUserPath(cwd),
    network: { mode: "lan" },
    port: 3456,
    token: generateToken(),
    wireProvider: "claude",
    allCwds: false,
    sandbox: false,
    dangerouslySkipPermissions: false,
  };
}

export function parseConfig(raw: unknown, source = "config"): BridgeConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${source} must be an object`);
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== CONFIG_VERSION) {
    throw new Error(`${source}.version must be ${CONFIG_VERSION}`);
  }
  if (typeof obj.cwd !== "string" || !obj.cwd.trim() || !isAbsolute(obj.cwd)) {
    throw new Error(`${source}.cwd must be a non-empty absolute path`);
  }
  const port = obj.port;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${source}.port must be an integer between 1 and 65535`);
  }
  if (typeof obj.token !== "string" || !obj.token.trim()) {
    throw new Error(`${source}.token must be a non-empty string`);
  }

  const network = parseNetwork(obj.network, `${source}.network`);
  const wireProvider: WireProvider =
    obj.wireProvider === undefined
      ? "claude"
      : obj.wireProvider === "claude" || obj.wireProvider === "codex"
        ? obj.wireProvider
        : (() => {
            throw new Error(`${source}.wireProvider must be "claude" or "codex"`);
          })();

  const out: BridgeConfig = {
    version: CONFIG_VERSION,
    cwd: obj.cwd,
    network,
    port,
    token: obj.token.trim(),
    wireProvider,
    allCwds: Boolean(obj.allCwds ?? false),
    sandbox: Boolean(obj.sandbox ?? false),
    dangerouslySkipPermissions: Boolean(obj.dangerouslySkipPermissions ?? false),
  };

  if (typeof obj.name === "string" && obj.name.trim()) out.name = obj.name.trim();
  if (typeof obj.agyBin === "string" && obj.agyBin.trim()) out.agyBin = obj.agyBin.trim();
  if (typeof obj.agent === "string" && obj.agent.trim()) out.agent = obj.agent.trim();

  return out;
}

function parseNetwork(raw: unknown, label: string): NetworkConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${label} must be an object`);
  }
  const obj = raw as Record<string, unknown>;
  if (obj.mode === "lan" || obj.mode === "tailscale") {
    return { mode: obj.mode };
  }
  if (obj.mode === "interface" && typeof obj.name === "string" && obj.name.trim()) {
    return { mode: "interface", name: obj.name.trim() };
  }
  throw new Error(`${label}.mode must be "lan", "tailscale", or "interface"`);
}

export function loadConfig(configPath: string): BridgeConfig | null {
  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw new Error(`Cannot read config ${configPath}: ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid JSON in config ${configPath}: ${(err as Error).message}`);
  }
  return parseConfig(parsed, configPath);
}

export function saveConfig(configPath: string, config: BridgeConfig): BridgeConfig {
  const validated = parseConfig(config, "config");
  const parent = dirname(configPath);
  mkdirSync(parent, { recursive: true, mode: 0o700 });

  const tmp = join(parent, `.config-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(validated, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    chmodSync(tmp, 0o600);
    renameSync(tmp, configPath);
    chmodSync(configPath, 0o600);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw new Error(`Cannot write config ${configPath}: ${(err as Error).message}`);
  }
  return validated;
}

function parseBoolString(value: string, key: string): boolean {
  if (value === "true" || value === "on" || value === "1") return true;
  if (value === "false" || value === "off" || value === "0") return false;
  throw new Error(`${key} must be on/off or true/false`);
}

export function updateConfig(
  config: BridgeConfig,
  key: string,
  value: string,
): BridgeConfig {
  const next: BridgeConfig = structuredClone(config);
  switch (key) {
    case "cwd":
      next.cwd = resolveUserPath(value);
      break;
    case "network":
      if (value === "lan" || value === "tailscale") {
        next.network = { mode: value };
      } else if (value.startsWith("interface:")) {
        next.network = { mode: "interface", name: value.slice(10).trim() };
      } else {
        throw new Error(`network must be lan, tailscale, or interface:<name>`);
      }
      break;
    case "port": {
      if (!/^\d+$/.test(value)) throw new Error("port must be an integer between 1 and 65535");
      next.port = Number(value);
      break;
    }
    case "token":
      next.token = value.trim();
      break;
    case "name":
      if (value === "none" || value === "default") delete next.name;
      else next.name = value.trim();
      break;
    case "wireProvider":
      if (value !== "claude" && value !== "codex") {
        throw new Error('wireProvider must be "claude" or "codex"');
      }
      next.wireProvider = value;
      break;
    case "allCwds":
      next.allCwds = parseBoolString(value, key);
      break;
    case "agyBin":
      if (value === "none" || value === "default") delete next.agyBin;
      else next.agyBin = resolveUserPath(value);
      break;
    case "sandbox":
      next.sandbox = parseBoolString(value, key);
      break;
    case "dangerouslySkipPermissions":
      next.dangerouslySkipPermissions = parseBoolString(value, key);
      break;
    case "agent":
      if (value === "none" || value === "default") delete next.agent;
      else next.agent = value.trim();
      break;
    default:
      throw new Error(`Unknown config key "${key}". Supported keys: ${CONFIG_KEYS.join(", ")}`);
  }
  return parseConfig(next, "config");
}

export function formatConfig(config: BridgeConfig, configPath: string): string {
  const network =
    config.network.mode === "interface"
      ? `interface:${config.network.name}`
      : config.network.mode;

  return [
    `Even Terminal AGY config (${configPath})`,
    "",
    `  cwd                         ${config.cwd}`,
    `  network                     ${network}`,
    `  port                        ${config.port}`,
    `  token                       ${maskToken(config.token)}`,
    `  name                        ${config.name ?? "(default)"}`,
    `  wireProvider                ${config.wireProvider}`,
    `  allCwds                     ${config.allCwds}`,
    `  agyBin                      ${config.agyBin ?? "(auto-detect)"}`,
    `  sandbox                     ${config.sandbox}`,
    `  dangerouslySkipPermissions  ${config.dangerouslySkipPermissions}`,
    `  agent                       ${config.agent ?? "(default)"}`,
  ].join("\n");
}
