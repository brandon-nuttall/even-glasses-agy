import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { homedir, networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";
import qrcodeTerminal from "qrcode-terminal";
import type { NetworkConfig } from "./config.js";
import type { WireProvider } from "./even/events.js";

export interface ResolvedHost {
  label: string;
  address: string;
}

export function getLanAddress(nets = networkInterfaces()): string | undefined {
  for (const ifaces of Object.values(nets)) {
    for (const iface of ifaces ?? []) {
      if (iface.family !== "IPv4" || iface.internal) continue;
      if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(iface.address)) {
        return iface.address;
      }
    }
  }
  return undefined;
}

export function getInterfaceIp(
  name: string,
  nets: Record<string, NetworkInterfaceInfo[] | undefined> = networkInterfaces(),
): string | undefined {
  const ifaces = nets[name];
  if (!ifaces) return undefined;
  for (const iface of ifaces) {
    if (iface.family === "IPv4") return iface.address;
  }
  return undefined;
}

export function getTailscaleIp(): string | undefined {
  const userSocket = process.env.TAILSCALE_SOCKET || join(homedir(), ".tailscale", "tailscaled.sock");
  const argSets: string[][] = [["ip", "-4"]];
  if (existsSync(userSocket)) {
    argSets.unshift(["--socket", userSocket, "ip", "-4"]);
  }

  for (const args of argSets) {
    try {
      const out = execFileSync("tailscale", args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 3000,
      });
      const first = out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => isIP(line) === 4);
      if (first) return first;
    } catch {
      // try next
    }
  }
  return undefined;
}

export function resolveHost(network: NetworkConfig): ResolvedHost {
  if (network.mode === "tailscale") {
    const ip = getTailscaleIp();
    if (!ip) {
      throw new Error(
        "Failed to detect Tailscale IPv4 address (is `tailscale` installed and connected?)",
      );
    }
    return { label: "Tailscale", address: ip };
  }

  if (network.mode === "interface") {
    const ip = getInterfaceIp(network.name);
    if (!ip) {
      throw new Error(`Failed to find IPv4 address for interface "${network.name}"`);
    }
    return { label: network.name, address: ip };
  }

  const lan = getLanAddress();
  return { label: "LAN", address: lan ?? "" };
}

export function buildPairingUrl(opts: {
  host: string;
  port: number;
  token: string;
  wireProvider: WireProvider;
  name?: string;
}): string {
  const params = new URLSearchParams({
    token: opts.token,
    defaultProvider: opts.wireProvider,
  });
  if (opts.name) {
    params.set("name", opts.name);
  }
  const address = opts.host || "localhost";
  return `http://${address}:${opts.port}?${params.toString()}`;
}

function truncPath(value: string, max: number): string {
  if (value.length <= max) return value;
  return `...${value.slice(-(max - 3))}`;
}

export function printPairingBanner(opts: {
  version: string;
  port: number;
  token: string;
  cwd: string;
  host: ResolvedHost;
  wireProvider: WireProvider;
  name?: string;
  printQr?: boolean;
  agyVersion?: string;
}): void {
  const labelWidth = Math.max("Local".length, "Token".length, "Name".length, "CWD".length, opts.host.label.length);
  const pad = (s: string) => s.padEnd(labelWidth);

  const logo = [
    "  ▄█████▄   ▄█████▄ ",
    "  ██   ██   ██   ██ ",
    "  ███████   ██  ▄▄▄ ",
    "  ██   ██   ██   ██ ",
    "  ██   ██   ▀█████▀ ",
  ];

  const lines = [
    `Even Terminal AGY v${opts.version}${opts.agyVersion ? ` (agy ${opts.agyVersion})` : ""}`,
    opts.name ? `${pad("Name")}:  ${opts.name}` : "",
    `${pad("Local")}:  http://localhost:${opts.port}`,
    opts.host.address ? `${pad(opts.host.label)}:  http://${opts.host.address}:${opts.port}` : "",
    `${pad("Token")}:  ${opts.token.slice(0, 8)}...${opts.token.slice(-4)}`,
    `${pad("CWD")}:  ${truncPath(opts.cwd, 42)}`,
  ].filter(Boolean);

  console.log("");
  for (let i = 0; i < Math.max(logo.length, lines.length); i++) {
    const left = (logo[i] ?? "").padEnd(22);
    console.log(`${left}  ${lines[i] ?? ""}`);
  }
  console.log("");
  console.log("  Connect Google Antigravity (agy) to Even Realities G2 glasses");
  console.log("  " + "─".repeat(62));
  console.log("");

  const url = buildPairingUrl({
    host: opts.host.address || "localhost",
    port: opts.port,
    token: opts.token,
    wireProvider: opts.wireProvider,
    name: opts.name,
  });

  if (opts.printQr !== false) {
    console.log(`  Full token: ${opts.token}`);
    console.log("");
    if (opts.host.address) {
      console.log(`  ${url}`);
      console.log("");
      qrcodeTerminal.generate(url, { small: true }, (code: string) => {
        console.log(code);
      });
    } else {
      console.log(`  Local URL: ${url}`);
      console.log("  Tip: pass --lan, --tailscale, or --interface <name> for phone pairing QR.\n");
    }
  }
}
