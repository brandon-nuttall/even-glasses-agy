import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PLUGIN_ID = "even-glasses";
export const SIDECAR_ID = "even-glasses/even-terminal";

export interface SidecarOptions {
  /** Override `~/.gemini/config` (primarily for testing). */
  geminiConfigDir?: string;
  /** Override bundled `agy-plugin/even-glasses` source directory. */
  pluginSourceDir?: string;
  /** Override PATH lookup for `even-terminal-agy` (primarily for testing). */
  cliPath?: string | null;
}

export interface SidecarStatus {
  pluginSourceDir: string;
  pluginSourceExists: boolean;
  pluginLinkPath: string;
  pluginLinked: boolean;
  pluginLinkTarget: string | null;
  configPath: string;
  pluginEnabled: boolean;
  sidecarEnabled: boolean;
  cliPath: string | null;
}

export interface SidecarInstallResult {
  pluginSourceDir: string;
  pluginLinkPath: string;
  configPath: string;
  cliPath: string | null;
  warning?: string;
}

export interface SidecarUninstallResult {
  pluginLinkPath: string;
  removedLink: boolean;
  configPath: string;
  updatedConfig: boolean;
  warning?: string;
}

function asPlainObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

export function resolveBundledPluginDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../agy-plugin/even-glasses");
}

export function resolveGeminiConfigDir(override?: string): string {
  return override ? resolve(override) : join(homedir(), ".gemini", "config");
}

export function findCliOnPath(): string | null {
  const cmd = process.platform === "win32" ? "where" : "which";
  const res = spawnSync(cmd, ["even-terminal-agy"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const first = res.stdout?.split(/\r?\n/)[0]?.trim();
  return res.status === 0 && first ? first : null;
}

function readGeminiConfig(configPath: string): Record<string, unknown> {
  if (!existsSync(configPath)) return {};
  const text = readFileSync(configPath, "utf8").trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid JSON in ${configPath}: ${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${configPath}`);
  }
  return parsed as Record<string, unknown>;
}

function writeGeminiConfig(configPath: string, data: Record<string, unknown>): void {
  const parent = dirname(configPath);
  mkdirSync(parent, { recursive: true });
  const tmp = join(parent, `.config-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, {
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
    throw new Error(`Cannot write ${configPath}: ${(err as Error).message}`);
  }
}

export function getSidecarStatus(opts: SidecarOptions = {}): SidecarStatus {
  const pluginSourceDir = opts.pluginSourceDir ? resolve(opts.pluginSourceDir) : resolveBundledPluginDir();
  const geminiConfigDir = resolveGeminiConfigDir(opts.geminiConfigDir);
  const pluginLinkPath = join(geminiConfigDir, "plugins", PLUGIN_ID);
  const configPath = join(geminiConfigDir, "config.json");
  const cliPath = opts.cliPath !== undefined ? opts.cliPath : findCliOnPath();

  let pluginLinked = false;
  let pluginLinkTarget: string | null = null;
  try {
    const st = lstatSync(pluginLinkPath);
    if (st.isSymbolicLink()) {
      pluginLinkTarget = readlinkSync(pluginLinkPath);
      pluginLinked = existsSync(join(pluginLinkPath, "plugin.json"));
    } else if (st.isDirectory()) {
      pluginLinked = existsSync(join(pluginLinkPath, "plugin.json"));
    }
  } catch {
    // not present
  }

  let pluginEnabled = false;
  let sidecarEnabled = false;
  if (existsSync(configPath)) {
    try {
      const cfg = readGeminiConfig(configPath);
      const plugins = asPlainObject(cfg.plugins);
      const sidecars = asPlainObject(cfg.sidecars);
      pluginEnabled = asPlainObject(plugins[PLUGIN_ID]).enabled === true;
      sidecarEnabled = asPlainObject(sidecars[SIDECAR_ID]).enabled === true;
    } catch {
      // leave false if unreadable
    }
  }

  return {
    pluginSourceDir,
    pluginSourceExists: existsSync(join(pluginSourceDir, "plugin.json")),
    pluginLinkPath,
    pluginLinked,
    pluginLinkTarget,
    configPath,
    pluginEnabled,
    sidecarEnabled,
    cliPath,
  };
}

export function installSidecar(opts: SidecarOptions = {}): SidecarInstallResult {
  const pluginSourceDir = opts.pluginSourceDir ? resolve(opts.pluginSourceDir) : resolveBundledPluginDir();
  if (!existsSync(join(pluginSourceDir, "plugin.json"))) {
    throw new Error(`Bundled plugin manifest not found at ${join(pluginSourceDir, "plugin.json")}`);
  }

  const geminiConfigDir = resolveGeminiConfigDir(opts.geminiConfigDir);
  const pluginsDir = join(geminiConfigDir, "plugins");
  const pluginLinkPath = join(pluginsDir, PLUGIN_ID);
  const configPath = join(geminiConfigDir, "config.json");

  mkdirSync(pluginsDir, { recursive: true });

  let existingStat: ReturnType<typeof lstatSync> | null = null;
  try {
    existingStat = lstatSync(pluginLinkPath);
  } catch {
    existingStat = null;
  }

  if (existingStat) {
    if (existingStat.isSymbolicLink()) {
      unlinkSync(pluginLinkPath);
    } else {
      throw new Error(
        `Existing non-symlink path at ${pluginLinkPath}; move or remove it before running sidecar install`,
      );
    }
  }

  symlinkSync(pluginSourceDir, pluginLinkPath, process.platform === "win32" ? "junction" : "dir");

  const cfg = readGeminiConfig(configPath);
  const plugins = asPlainObject(cfg.plugins);
  const sidecars = asPlainObject(cfg.sidecars);
  plugins[PLUGIN_ID] = { ...asPlainObject(plugins[PLUGIN_ID]), enabled: true };
  sidecars[SIDECAR_ID] = { ...asPlainObject(sidecars[SIDECAR_ID]), enabled: true };
  cfg.plugins = plugins;
  cfg.sidecars = sidecars;
  writeGeminiConfig(configPath, cfg);

  const cliPath = opts.cliPath !== undefined ? opts.cliPath : findCliOnPath();
  let warning: string | undefined;
  if (!cliPath) {
    warning =
      "`even-terminal-agy` was not found on PATH. Install it globally (`npm install -g even-terminal-agy`) so Antigravity Desktop can launch the sidecar.";
  } else if (cliPath.includes("_npx") || pluginSourceDir.includes("_npx")) {
    warning =
      "Installed from an ephemeral npx cache path. Run `npm install -g even-terminal-agy && even-terminal-agy sidecar install` for a durable setup.";
  }

  return {
    pluginSourceDir,
    pluginLinkPath,
    configPath,
    cliPath,
    warning,
  };
}

export function uninstallSidecar(opts: SidecarOptions = {}): SidecarUninstallResult {
  const geminiConfigDir = resolveGeminiConfigDir(opts.geminiConfigDir);
  const pluginLinkPath = join(geminiConfigDir, "plugins", PLUGIN_ID);
  const configPath = join(geminiConfigDir, "config.json");

  let removedLink = false;
  let warning: string | undefined;
  try {
    const st = lstatSync(pluginLinkPath);
    if (st.isSymbolicLink()) {
      unlinkSync(pluginLinkPath);
      removedLink = true;
    } else {
      warning = `Left non-symlink path untouched at ${pluginLinkPath}`;
    }
  } catch {
    // not present
  }

  let updatedConfig = false;
  if (existsSync(configPath)) {
    const cfg = readGeminiConfig(configPath);
    const plugins = asPlainObject(cfg.plugins);
    const sidecars = asPlainObject(cfg.sidecars);
    if (PLUGIN_ID in plugins) {
      delete plugins[PLUGIN_ID];
      updatedConfig = true;
      if (Object.keys(plugins).length === 0) delete cfg.plugins;
      else cfg.plugins = plugins;
    }
    if (SIDECAR_ID in sidecars) {
      delete sidecars[SIDECAR_ID];
      updatedConfig = true;
      if (Object.keys(sidecars).length === 0) delete cfg.sidecars;
      else cfg.sidecars = sidecars;
    }
    if (updatedConfig) {
      writeGeminiConfig(configPath, cfg);
    }
  }

  return {
    pluginLinkPath,
    removedLink,
    configPath,
    updatedConfig,
    warning,
  };
}

export function formatSidecarStatus(status: SidecarStatus): string {
  const linkState = status.pluginLinked
    ? status.pluginLinkTarget
      ? `linked -> ${status.pluginLinkTarget}`
      : "installed"
    : "not installed";
  return [
    `Even Terminal AGY Antigravity Sidecar`,
    "",
    `  CLI on PATH     ${status.cliPath ?? "(NOT FOUND — run: npm install -g even-terminal-agy)"}`,
    `  Plugin symlink  ${linkState} (${status.pluginLinkPath})`,
    `  Plugin enabled  ${status.pluginEnabled}`,
    `  Sidecar enabled ${status.sidecarEnabled} (${SIDECAR_ID})`,
    `  Config file     ${status.configPath}`,
  ].join("\n");
}
