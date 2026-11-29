import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDefaultConfig,
  loadConfig,
  saveConfig,
  updateConfig,
} from "../src/config.js";
import { buildPairingUrl, getInterfaceIp, getLanAddress, printPairingBanner } from "../src/net.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("config & network helpers", () => {
  it("saves, loads, and updates persistent config with 0600 permissions", () => {
    const dir = mkdtempSync(join(tmpdir(), "even-agy-cfg-"));
    tempDirs.push(dir);
    const path = join(dir, "config.json");

    const def = createDefaultConfig("/tmp/workspace");
    saveConfig(path, def);

    const mode = statSync(path).mode & 0o777;
    expect(mode).toBe(0o600);

    const loaded = loadConfig(path);
    expect(loaded).toEqual(def);

    const updated = updateConfig(
      updateConfig(loaded!, "network", "tailscale"),
      "port",
      "4567",
    );
    expect(updated.network).toEqual({ mode: "tailscale" });
    expect(updated.port).toBe(4567);
  });

  it("extracts LAN / interface IPv4 and builds standard Even Terminal pairing URLs", () => {
    const fakeNets = {
      lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4" as const, mac: "", internal: true, cidr: "127.0.0.1/8" }],
      wlan0: [{ address: "192.168.1.42", netmask: "255.255.255.0", family: "IPv4" as const, mac: "", internal: false, cidr: "192.168.1.42/24" }],
    };

    expect(getLanAddress(fakeNets)).toBe("192.168.1.42");
    expect(getInterfaceIp("wlan0", fakeNets)).toBe("192.168.1.42");
    expect(
      buildPairingUrl({
        host: "100.64.0.1",
        port: 3456,
        token: "abc123",
        wireProvider: "claude",
        name: "devbox",
      }),
    ).toBe("http://100.64.0.1:3456?token=abc123&defaultProvider=claude&name=devbox");
  });

  it("does not print the full pairing token when printQr is false", () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args) => {
      lines.push(args.join(" "));
    });
    try {
      printPairingBanner({
        version: "0.1.0",
        port: 3456,
        token: "super-secret-token-value-1234",
        cwd: "/tmp/workspace",
        host: { label: "Tailscale", address: "100.64.0.1" },
        wireProvider: "claude",
        printQr: false,
      });
    } finally {
      spy.mockRestore();
    }
    const output = lines.join("\n");
    expect(output).not.toContain("super-secret-token-value-1234");
    expect(output).toContain("super-se...1234");
  });
});
