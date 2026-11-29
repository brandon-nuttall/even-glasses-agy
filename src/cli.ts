#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AcpRpcError, AgyAcpClient, resolveAgyBinary } from "./acp/client.js";
import {
  createDefaultConfig,
  formatConfig,
  loadConfig,
  maskToken,
  resolveConfigPath,
  resolveUserPath,
  saveConfig,
  updateConfig,
  type BridgeConfig,
} from "./config.js";
import { resolveWireProvider } from "./even/events.js";
import { getLanAddress, getTailscaleIp, printPairingBanner, resolveHost } from "./net.js";
import { startServer } from "./server/server.js";
import { formatSidecarStatus, getSidecarStatus, installSidecar, uninstallSidecar } from "./sidecar.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, "../package.json"), "utf8")) as {
  version: string;
};

interface ParsedCli {
  command: "start" | "config" | "doctor" | "probe" | "sidecar" | "help" | "version";
  positionals: string[];
  flags: {
    port?: number;
    token?: string;
    name?: string;
    cwd?: string;
    allCwds?: boolean;
    lan?: boolean;
    tailscale?: boolean;
    interfaceName?: string;
    wireProvider?: string;
    agyBin?: string;
    sandbox?: boolean;
    dangerouslySkipPermissions?: boolean;
    agent?: string;
    addDirs: string[];
    allowCors?: boolean;
    noQr?: boolean;
    verbose?: boolean;
    configPath?: string;
    reset?: boolean;
  };
}

function parseArgs(argv: string[]): ParsedCli {
  const flags: ParsedCli["flags"] = { addDirs: [] };
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      return { command: "help", positionals, flags };
    }
    if (arg === "-v" || arg === "--version") {
      return { command: "version", positionals, flags };
    }
    if (arg === "-p" || arg === "--port") {
      const rawPort = requireNext(argv, ++i, arg);
      if (!/^\d+$/.test(rawPort)) {
        throw new Error(`Invalid port "${rawPort}": must be an integer between 1 and 65535`);
      }
      const parsedPort = Number(rawPort);
      if (parsedPort < 1 || parsedPort > 65535) {
        throw new Error(`Invalid port "${rawPort}": must be an integer between 1 and 65535`);
      }
      flags.port = parsedPort;
    } else if (arg === "-t" || arg === "--token") {
      flags.token = requireNext(argv, ++i, arg);
    } else if (arg === "-n" || arg === "--name") {
      flags.name = requireNext(argv, ++i, arg);
    } else if (arg === "-d" || arg === "--cwd") {
      flags.cwd = requireNext(argv, ++i, arg);
    } else if (arg === "-a" || arg === "--all-cwds") {
      flags.allCwds = true;
    } else if (arg === "--lan") {
      flags.lan = true;
    } else if (arg === "-T" || arg === "--tailscale") {
      flags.tailscale = true;
    } else if (arg === "-i" || arg === "--interface" || arg === "--if") {
      flags.interfaceName = requireNext(argv, ++i, arg);
    } else if (arg === "--wire-provider") {
      flags.wireProvider = requireNext(argv, ++i, arg);
    } else if (arg === "--agy-bin") {
      flags.agyBin = requireNext(argv, ++i, arg);
    } else if (arg === "--sandbox") {
      flags.sandbox = true;
    } else if (arg === "--dangerously-skip-permissions") {
      flags.dangerouslySkipPermissions = true;
    } else if (arg === "--agent") {
      flags.agent = requireNext(argv, ++i, arg);
    } else if (arg === "--add-dir") {
      flags.addDirs.push(resolveUserPath(requireNext(argv, ++i, arg)));
    } else if (arg === "--allow-cors") {
      flags.allowCors = true;
    } else if (arg === "--no-cors") {
      flags.allowCors = false;
    } else if (arg === "--no-qr") {
      flags.noQr = true;
    } else if (arg === "--verbose") {
      flags.verbose = true;
    } else if (arg === "--config") {
      flags.configPath = requireNext(argv, ++i, arg);
    } else if (arg === "--reset") {
      flags.reset = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  const first = positionals[0];
  if (first === "start" || first === "config" || first === "doctor" || first === "probe" || first === "sidecar") {
    return { command: first, positionals: positionals.slice(1), flags };
  }
  return { command: "start", positionals, flags };
}

function requireNext(argv: string[], index: number, flag: string): string {
  const val = argv[index];
  if (!val || val.startsWith("-")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return val;
}

function printHelp(): void {
  console.log(`even-terminal-agy v${pkg.version}
Connect Google Antigravity (agy) to Even Realities G2 smart glasses + R1 ring.

Usage:
  even-terminal-agy [start] [options]
  even-terminal-agy config [key] [value] [--reset]
  even-terminal-agy doctor [--agy-bin <path>]
  even-terminal-agy probe "<prompt>"
  even-terminal-agy sidecar <install|uninstall|status>

Options:
  -p, --port <n>                     Server port (default: 3456)
  -t, --token <str>                  Override pairing token
  -n, --name <str>                   Display name in Even App
  -d, --cwd <path>                   Default project directory
  -a, --all-cwds                     Show sessions from all directories
  --lan                              Bind and advertise LAN IPv4 (default)
  -T, --tailscale                    Bind and advertise Tailscale IPv4
  -i, --interface <name>             Bind to specific interface IPv4
  --wire-provider <claude|codex>     Wire label for Even App (default: claude)
  --agy-bin <path>                   Explicit path to agy binary
  --sandbox                          Launch agy acp with --sandbox
  --dangerously-skip-permissions     Auto-approve all tool permissions in agy acp
  --agent <name>                     Named agent for agy acp (--agent)
  --add-dir <path>                   Additional workspace root (repeatable)
  --allow-cors                       Enable permissive CORS (default: on)
  --no-cors                          Disable permissive CORS headers
  --no-qr                            Suppress QR code and full token output
  --verbose                          Print agy acp stderr diagnostics
  --config <path>                    Custom config file (default: ~/.even-terminal-agy/config.json)
  -h, --help                         Show help
  -v, --version                      Show version

Glasses Voice / Slash Commands:
  /status                            Show active session, model, mode, and tier
  /model [name]                      List or switch model (or say "switch model to ...")
  /effort [low|medium|high|xhigh]    Set thinking effort level
  /mode [default|accept-edits|plan]  Switch permission mode`);
}

function loadOrCreateConfig(configPath: string): BridgeConfig {
  const existing = loadConfig(configPath);
  if (existing) return existing;
  const created = createDefaultConfig(process.cwd());
  saveConfig(configPath, created);
  return created;
}

function checkPortAvailable(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createNetServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(port, host);
  });
}

async function runConfig(parsed: ParsedCli): Promise<void> {
  const configPath = resolveConfigPath(parsed.flags.configPath);
  if (parsed.flags.reset) {
    const fresh = createDefaultConfig(parsed.flags.cwd ? resolveUserPath(parsed.flags.cwd) : process.cwd());
    saveConfig(configPath, fresh);
    console.log(`[config] Reset ${configPath}`);
    console.log(formatConfig(fresh, configPath));
    return;
  }

  let config = loadOrCreateConfig(configPath);
  const [key, value] = parsed.positionals;
  if (key !== undefined) {
    if (value === undefined) {
      throw new Error(`config update requires both <key> and <value>`);
    }
    config = updateConfig(config, key, value);
    saveConfig(configPath, config);
    const shown = key === "token" ? maskToken(config.token) : value;
    console.log(`[config] Updated ${key}: ${shown}`);
    return;
  }

  console.log(formatConfig(config, configPath));
}

async function runDoctor(parsed: ParsedCli): Promise<void> {
  const configPath = resolveConfigPath(parsed.flags.configPath);
  const config = loadConfig(configPath) ?? createDefaultConfig(process.cwd());
  const socketPath = process.env.AGY_ACP_SOCKET;
  const bin = socketPath ? "(host socket)" : resolveAgyBinary(parsed.flags.agyBin ?? config.agyBin);

  console.log(`even-terminal-agy doctor\n`);
  console.log(`  Node.js:     ${process.version}`);

  let agyVersion = "host socket";
  let hasAgy = Boolean(socketPath);
  if (!socketPath) {
    try {
      agyVersion = execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 4000 }).trim();
      hasAgy = true;
    } catch {
      // ignore
    }
  }
  console.log(`  agy binary:  ${bin} (${hasAgy ? agyVersion : "MISSING"})`);

  const lanIp = getLanAddress();
  const tsIp = getTailscaleIp();
  const portFree = await checkPortAvailable(parsed.flags.port ?? config.port);
  console.log(`  LAN IPv4:    ${lanIp ?? "(none)"}`);
  console.log(`  Tailscale:   ${tsIp ?? "(not detected)"}`);
  console.log(`  Port ${parsed.flags.port ?? config.port}:  ${portFree ? "available" : "in use"}`);

  if (!hasAgy) {
    console.error(`\n[FAIL] agy CLI not found. Install it with: curl -fsSL https://antigravity.google/cli/install.sh | bash`);
    process.exitCode = 1;
    return;
  }

  const client = new AgyAcpClient({
    bin,
    cwd: config.cwd,
    onStderr: parsed.flags.verbose ? (line) => console.error(`[agy stderr] ${line}`) : undefined,
  });

  try {
    const init = await client.initialize();
    console.log(
      `  ACP server:  ${init.agentInfo?.name ?? "Antigravity"} ${init.agentInfo?.version ?? ""} (protocol v${init.protocolVersion})`,
    );

    try {
      const list = await client.listSessions({ cwd: config.cwd });
      console.log(`  Auth status: authenticated (${list.sessions.length} session(s) in ${config.cwd})`);
    } catch (err) {
      if (err instanceof AcpRpcError && err.isAuthRequired) {
        console.log(`  Auth status: NOT authenticated (-32000). Run \`agy acp --login\` or \`agy\` to sign in.`);
        process.exitCode = 1;
      } else {
        console.log(`  Auth check:  ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } catch (err) {
    console.error(`\n[FAIL] agy acp initialize failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  } finally {
    client.stop();
  }
}

async function runProbe(parsed: ParsedCli): Promise<void> {
  const promptText = parsed.positionals.join(" ").trim() || "Reply with only OK";
  const configPath = resolveConfigPath(parsed.flags.configPath);
  const config = loadConfig(configPath) ?? createDefaultConfig(process.cwd());
  const cwd = parsed.flags.cwd ? resolveUserPath(parsed.flags.cwd) : config.cwd;
  const bin = parsed.flags.agyBin ?? config.agyBin;

  const client = new AgyAcpClient({
    bin,
    cwd,
    sandbox: parsed.flags.sandbox ?? config.sandbox,
    dangerouslySkipPermissions:
      parsed.flags.dangerouslySkipPermissions ?? config.dangerouslySkipPermissions,
    agent: parsed.flags.agent ?? config.agent,
    addDirs: parsed.flags.addDirs,
    onStderr: parsed.flags.verbose ? (line) => console.error(`[agy stderr] ${line}`) : undefined,
  });

  const { createAgyProvider } = await import("./even/provider.js");
  let resolveDone!: () => void;
  const donePromise = new Promise<void>((r) => {
    resolveDone = r;
  });

  const provider = createAgyProvider(
    (_sid, msg) => {
      if (msg.type === "text_delta") {
        process.stdout.write(msg.text);
      } else if (msg.type === "tool_start") {
        console.log(`\n[tool_start] ${msg.name}`);
      } else if (msg.type === "tool_end") {
        console.log(`[tool_end] ${msg.summary}`);
      } else if (msg.type === "permission_request") {
        console.log(`\n[permission_request] ${msg.description} (auto-denying in probe mode)`);
        provider.respondPermission(_sid, "deny");
      } else if (msg.type === "result") {
        console.log(
          `\n[result] success=${msg.success} duration=${msg.durationMs}ms in=${msg.inputTokens} out=${msg.outputTokens}`,
        );
      } else if (msg.type === "error") {
        console.error(`\n[error] ${msg.message}`);
      } else if (msg.type === "status" && msg.state === "idle") {
        resolveDone();
      }
    },
    { client, cwd },
  );

  try {
    const res = await provider.prompt(undefined, promptText, cwd);
    console.log(`[probe] session=${res.sessionId}`);
    await donePromise;
  } finally {
    provider.close?.();
  }
}

async function runStart(parsed: ParsedCli): Promise<void> {
  const configPath = resolveConfigPath(parsed.flags.configPath);
  const config = loadOrCreateConfig(configPath);
  const f = parsed.flags;

  const network = f.tailscale
    ? { mode: "tailscale" as const }
    : f.interfaceName
      ? { mode: "interface" as const, name: f.interfaceName }
      : f.lan
        ? { mode: "lan" as const }
        : config.network;

  const host = resolveHost(network);
  const port = f.port ?? Number(process.env.PORT || config.port);
  const token = f.token ?? process.env.BRIDGE_TOKEN ?? config.token;
  const cwd = f.cwd ? resolveUserPath(f.cwd) : process.env.PROJECT_DIR || config.cwd;
  const name = f.name ?? process.env.EVEN_TERMINAL_NAME ?? config.name;
  const wireProvider = resolveWireProvider(f.wireProvider ?? config.wireProvider);
  const allCwds = f.allCwds ?? config.allCwds;
  const bin = f.agyBin ?? config.agyBin;

  let agyVersion = "";
  if (!process.env.AGY_ACP_SOCKET) {
    try {
      agyVersion = execFileSync(resolveAgyBinary(bin), ["--version"], {
        encoding: "utf8",
        timeout: 3000,
      }).trim();
    } catch {
      // ignore
    }
  }

  const server = await startServer({
    port,
    host: host.address || "127.0.0.1",
    token,
    cwd,
    allCwds,
    wireProvider,
    bin,
    sandbox: f.sandbox ?? config.sandbox,
    dangerouslySkipPermissions:
      f.dangerouslySkipPermissions ?? config.dangerouslySkipPermissions,
    agent: f.agent ?? config.agent,
    addDirs: f.addDirs,
    allowCors: f.allowCors ?? true,
    exposeType: network.mode === "tailscale" ? "tailscale" : "off",
    packageVersion: pkg.version,
    onStderr: f.verbose ? (line) => console.error(`[agy acp] ${line}`) : undefined,
  });

  printPairingBanner({
    version: pkg.version,
    port: server.port,
    token: server.token,
    cwd,
    host,
    wireProvider,
    name,
    printQr: !f.noQr,
    agyVersion,
  });

  const shutdown = async (sig: string) => {
    console.log(`\n[server] Received ${sig}, shutting down...`);
    await server.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

async function runSidecar(parsed: ParsedCli): Promise<void> {
  const action = parsed.positionals[0] ?? "status";
  if (action === "status") {
    console.log(formatSidecarStatus(getSidecarStatus()));
    return;
  }
  if (action === "install") {
    const res = installSidecar();
    console.log(`[sidecar] Linked plugin: ${res.pluginLinkPath} -> ${res.pluginSourceDir}`);
    console.log(`[sidecar] Enabled even-glasses plugin & sidecar in ${res.configPath}`);
    if (res.warning) {
      console.warn(`[sidecar] Warning: ${res.warning}`);
    } else {
      console.log(`[sidecar] Antigravity Desktop will now auto-start even-terminal-agy.`);
    }
    return;
  }
  if (action === "uninstall") {
    const res = uninstallSidecar();
    if (res.removedLink) {
      console.log(`[sidecar] Removed plugin symlink: ${res.pluginLinkPath}`);
    }
    if (res.updatedConfig) {
      console.log(`[sidecar] Disabled even-glasses plugin & sidecar in ${res.configPath}`);
    }
    if (res.warning) {
      console.warn(`[sidecar] Warning: ${res.warning}`);
    }
    if (!res.removedLink && !res.updatedConfig) {
      console.log(`[sidecar] Nothing to remove (sidecar was not installed).`);
    }
    return;
  }
  throw new Error(`Unknown sidecar subcommand "${action}". Use: install, uninstall, or status`);
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  switch (parsed.command) {
    case "help":
      printHelp();
      return;
    case "version":
      console.log(pkg.version);
      return;
    case "config":
      await runConfig(parsed);
      return;
    case "doctor":
      await runDoctor(parsed);
      return;
    case "probe":
      await runProbe(parsed);
      return;
    case "sidecar":
      await runSidecar(parsed);
      return;
    case "start":
      await runStart(parsed);
      return;
  }
}

main().catch((err) => {
  console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
