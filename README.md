# even-terminal-agy

Connect **Google Antigravity (`agy`)** to **Even Realities G2 smart glasses + R1 ring** via the official Even App's **Terminal Mode** — working the same way `@evenrealities/even-terminal` works for Claude Code and Codex.

```
┌──────────────────┐        ┌──────────────────────┐        ┌─────────────────┐
│   Even App       │◄──SSE──│  even-terminal-agy   │◄──ACP──│    agy acp      │
│  (iOS / Android) │  REST  │  HTTP bridge (:3456) │ JSON-  │ (Antigravity    │
│   BLE ↕          │        │  LAN / Tailscale     │  RPC   │  CLI 1.5.20+)   │
└────────┬─────────┘        └──────────────────────┘        └─────────────────┘
         │
   ┌─────┴─────┐
   │  G2 HUD   │  576×288 display + voice mic
   │  R1 Ring  │  scroll / approve / deny / interrupt
   └───────────┘
```

## Features

- **Official ACP Backend (`agy acp`)**: Uses Antigravity CLI's native Agent Client Protocol JSON-RPC stdio server (`agy acp`) for real-time streaming, tool calls, session persistence, and cached Google/Enterprise auth.
- **Full Even Terminal Wire Compatibility**: Implements the `/api/*` REST + `/api/events` SSE contract (`status`, `text_delta`, `tool_start`, `tool_end`, `task_progress`, `running_stats`, `permission_request`, `permission_result`, `user_question`, `question_answer`, `user_prompt`, `notification`, `result`, `error`) with 500-event ring buffer replay and 15s heartbeats.
- **QR Code Pairing (LAN & Tailscale)**: Prints a scannable pairing QR code (`http://<host>:<port>?token=<token>&defaultProvider=claude`) ready for the Even App's Terminal Mode scanner.
- **Hands-Free Approvals & Questions**: Approving/denying tool calls (`allow_once`, `allow_always`, `reject_once`) and answering selectable elicitation prompts work directly from the G2 + R1 ring (with safe conversational fallback for freeform prompts and an escape `✕ Cancel` option).
- **Voice & Slash Controls**: Switch models, thinking effort, or permission mode directly from the glasses without wasting an LLM turn:
  - `/status` — active session, model, mode, and tier
  - `/model` or `"switch model to claude opus"` — list or switch models
  - `/effort <low|medium|high|xhigh>` or `"set effort to xhigh"` — switch thinking level
  - `/mode <default|accept-edits|plan>` — switch permission mode
- **Antigravity App Plugin & Sidecar**: Includes `agy-plugin/even-glasses/` so the bridge can run automatically as an Antigravity App sidecar.

## Requirements

- **Node.js 20+**
- **Google Antigravity CLI (`agy`) authenticated on the host** (`agy` or `agy acp --login`). The Docker setup keeps this credential on the host and exposes it through `AGY_ACP_SOCKET`.
- **Even Realities G2** (+ optional R1 ring) paired with the **Even App**
- Optional: **Tailscale** on your workstation and phone for cellular / away-from-desk access

## Quick Start

Run directly with `npx` (no clone required):

```bash
# Verify your environment and `agy acp` connection:
npx even-terminal-agy doctor

# Start the bridge and scan the QR code in Even App → Terminal Mode:
npx even-terminal-agy --lan        # same Wi-Fi LAN
npx even-terminal-agy --tailscale  # over Tailscale (recommended away from desk)
```

Or install globally:

```bash
npm install -g even-terminal-agy
even-terminal-agy doctor
even-terminal-agy --tailscale
```

Run a one-shot live ACP sanity probe from your terminal:

```bash
npx even-terminal-agy probe "Reply with only OK"
```

<details>
<summary>Install from source</summary>

```bash
git clone https://github.com/brandon-nuttall/even-terminal-agy.git
cd even-terminal-agy
npm install
npm run build
npm link   # optional: installs `even-terminal-agy` globally on PATH
```

</details>

## Docker

The image carries only the Node bridge. Antigravity stays authenticated on the
host: a small host service exposes `agy acp` through a private Unix socket, and
the container connects through `AGY_ACP_SOCKET`. No Google login, token, or
Antigravity profile is mounted into the container. The only host secret the
container reads is the bridge config with its own pairing token, mounted
read-only.

See [docs/docker.md](docs/docker.md) for the host unit, the build, and the
verification steps.
[`docker-compose.example.yml`](docker-compose.example.yml) is a starting point.

## Prior art

A 2026-11-29 survey found an existing public project —
[`karaage0703/xangi`](https://github.com/karaage0703/xangi) — that combines an
Antigravity CLI backend with an Even Terminal-compatible REST/SSE device API.
This bridge is a narrower, newer ACP-based (`agy acp`) variant, not a first;
details in [docs/prior-art.md](docs/prior-art.md).

## CLI Reference

```text
even-terminal-agy [start] [options]
even-terminal-agy config [key] [value] [--reset]
even-terminal-agy doctor [--agy-bin <path>]
even-terminal-agy probe "<prompt>"
```

| Flag | Description |
| --- | --- |
| `-p, --port <n>` | Server port (default: `3456`) |
| `-t, --token <str>` | Override pairing token |
| `-n, --name <str>` | Display name shown in the Even App |
| `-d, --cwd <path>` | Default workspace directory |
| `-a, --all-cwds` | List sessions from all directories |
| `--lan` | Bind and advertise detected private LAN IPv4 |
| `-T, --tailscale` | Bind and advertise Tailscale IPv4 |
| `-i, --interface <name>` | Bind to a specific network interface's IPv4 |
| `--wire-provider <claude\|codex>` | Wire provider tag for Even App session filtering (default: `claude`) |
| `--agy-bin <path>` | Explicit path to the `agy` binary |
| `--sandbox` | Launch `agy acp` with `--sandbox` |
| `--dangerously-skip-permissions` | Launch `agy acp` with `--dangerously-skip-permissions` |
| `--agent <name>` | Named custom agent (`agy acp --agent`) |
| `--add-dir <path>` | Extra workspace directory (repeatable) |
| `--allow-cors` / `--no-cors` | Enable or disable permissive CORS headers (default: enabled) |
| `--no-qr` | Suppress QR code and full pairing token output |
| `--verbose` | Print `agy acp` stderr diagnostics |
| `--config <path>` | Custom config file path (default: `~/.even-terminal-agy/config.json`) |

Persistent configuration is stored at `~/.even-terminal-agy/config.json` with `0600` file permissions:

```bash
even-terminal-agy config network tailscale
even-terminal-agy config port 3456
even-terminal-agy config allCwds true
```

Environment variables:

| Name | Purpose |
| --- | --- |
| `AGY_ACP_SOCKET` | Path to a host-side authenticated `agy acp` Unix socket. When set, the bridge does not launch `agy` and needs no Antigravity credential in its filesystem. |
| `AGY_BIN` | Explicit path to the `agy` CLI binary (overridden by `--agy-bin`). |
| `BRIDGE_TOKEN` | Override the pairing bearer token (overridden by `--token`). |
| `PORT` | Override the HTTP server port (overridden by `--port`). |
| `PROJECT_DIR` | Default workspace directory (overridden by `--cwd`). |
| `EVEN_TERMINAL_NAME` | Display name shown in the Even App (overridden by `--name`). |
| `TAILSCALE_SOCKET` | Custom `tailscaled.sock` path when running userspace `tailscaled`. |

## Antigravity App Sidecar & Skill Plugin

To run `even-terminal-agy` automatically whenever Antigravity Desktop App is running:

1. Install the CLI globally (`npm install -g even-terminal-agy`, or `npm link` from a source checkout).
2. Symlink `agy-plugin/even-glasses` into `~/.gemini/config/plugins/even-glasses`:

   ```bash
   mkdir -p ~/.gemini/config/plugins
   ln -s "$(pwd)/agy-plugin/even-glasses" ~/.gemini/config/plugins/even-glasses
   ```

3. Enable the plugin and sidecar in `~/.gemini/config/config.json`:

   ```json
   {
     "plugins": {
       "even-glasses": { "enabled": true }
     },
     "sidecars": {
       "even-glasses/even-terminal": { "enabled": true }
     }
   }
   ```

## Development & Testing

```bash
npm run typecheck
npm run build
npm test
```

## Troubleshooting

- **`Auth status: NOT authenticated (-32000)`**: Run `agy` or `agy acp --login` once on the host machine to cache credentials.
- **Sessions don't show up in Even App**: Keep `--wire-provider claude` (the default); the Even App filters its session list to providers it recognizes (`claude` / `codex`).
- **Tailscale IP not detected**: Ensure `tailscale ip -4` succeeds on the host (or set `TAILSCALE_SOCKET` if running userspace `tailscaled`).

## License

MIT
