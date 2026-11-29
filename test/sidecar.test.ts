import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PLUGIN_ID,
  SIDECAR_ID,
  formatSidecarStatus,
  getSidecarStatus,
  installSidecar,
  uninstallSidecar,
} from "../src/sidecar.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Antigravity sidecar installer", () => {
  it("installs plugin symlink, merges config.json with 0600 perms, reports status, and uninstalls cleanly", () => {
    const geminiConfigDir = makeTempDir("agy-gemini-cfg-");
    const configPath = join(geminiConfigDir, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          sidecars: {
            "swarm/swarm_board": { schemaVersion: 1 },
          },
          userSettings: {
            enableTerminalSandbox: false,
          },
        },
        null,
        2,
      ),
    );

    const installed = installSidecar({
      geminiConfigDir,
      cliPath: "/usr/local/bin/even-terminal-agy",
    });
    expect(installed.warning).toBeUndefined();
    expect(existsSync(join(installed.pluginLinkPath, "plugin.json"))).toBe(true);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);

    const cfgAfterInstall = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    expect(cfgAfterInstall).toMatchObject({
      plugins: { [PLUGIN_ID]: { enabled: true } },
      sidecars: {
        "swarm/swarm_board": { schemaVersion: 1 },
        [SIDECAR_ID]: { enabled: true },
      },
      userSettings: { enableTerminalSandbox: false },
    });

    const status = getSidecarStatus({
      geminiConfigDir,
      cliPath: "/usr/local/bin/even-terminal-agy",
    });
    expect(status.pluginLinked).toBe(true);
    expect(status.pluginEnabled).toBe(true);
    expect(status.sidecarEnabled).toBe(true);
    expect(formatSidecarStatus(status)).toContain("Sidecar enabled true");

    // Re-running install is idempotent
    const reinstalled = installSidecar({
      geminiConfigDir,
      cliPath: "/usr/local/bin/even-terminal-agy",
    });
    expect(reinstalled.pluginLinkPath).toBe(installed.pluginLinkPath);

    // Uninstall removes symlink and even-glasses entries while preserving other settings
    const uninstalled = uninstallSidecar({ geminiConfigDir });
    expect(uninstalled.removedLink).toBe(true);
    expect(uninstalled.updatedConfig).toBe(true);
    expect(existsSync(installed.pluginLinkPath)).toBe(false);

    const cfgAfterUninstall = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    expect(cfgAfterUninstall).toEqual({
      sidecars: {
        "swarm/swarm_board": { schemaVersion: 1 },
      },
      userSettings: {
        enableTerminalSandbox: false,
      },
    });
  });

  it("warns when CLI is missing from PATH or running from ephemeral npx cache", () => {
    const dir1 = makeTempDir("agy-sidecar-warn1-");
    const res1 = installSidecar({ geminiConfigDir: dir1, cliPath: null });
    expect(res1.warning).toContain("not found on PATH");

    const dir2 = makeTempDir("agy-sidecar-warn2-");
    const res2 = installSidecar({
      geminiConfigDir: dir2,
      cliPath: "/home/user/.npm/_npx/12345/node_modules/.bin/even-terminal-agy",
    });
    expect(res2.warning).toContain("ephemeral npx");
  });

  it("refuses to overwrite a non-symlink directory at the plugin destination", () => {
    const geminiConfigDir = makeTempDir("agy-sidecar-dir-");
    mkdirSync(join(geminiConfigDir, "plugins", PLUGIN_ID), { recursive: true });
    expect(() =>
      installSidecar({ geminiConfigDir, cliPath: "/usr/local/bin/even-terminal-agy" }),
    ).toThrow(/non-symlink/i);
  });
});
