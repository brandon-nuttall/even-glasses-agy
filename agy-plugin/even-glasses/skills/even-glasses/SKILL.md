---
name: even-glasses
description: Manage, inspect, and troubleshoot the Even Realities G2 smart-glasses bridge (even-terminal-agy) for Google Antigravity.
---

# Even Realities G2 Bridge (`even-terminal-agy`)

Use this skill when the user asks about pairing, monitoring, or troubleshooting their Even Realities G2 smart glasses + R1 ring integration with Antigravity (`agy`).

## Diagnostics

1. Run health and ACP checks:

   ```bash
   even-terminal-agy doctor
   ```

2. Inspect current persistent configuration (`~/.even-terminal-agy/config.json`):

   ```bash
   even-terminal-agy config
   ```

3. Check if the bridge server is currently listening locally:

   ```bash
   curl -sS http://127.0.0.1:3456/health
   ```

## Pairing with the Even App

Start the bridge in foreground mode (over Tailscale or LAN) to display the pairing QR code:

```bash
even-terminal-agy --tailscale
# or on the same Wi-Fi LAN:
even-terminal-agy --lan
```

Scan the printed QR code in the **Even App -> Terminal Mode** on the phone.

## Sidecar Lifecycle

To run the bridge automatically alongside Antigravity Desktop App:
1. Ensure `even-terminal-agy` is installed globally (`npm install -g even-terminal-agy`, or `npm link` from source).
2. Configure network mode and pair once interactively (`even-terminal-agy config network tailscale && even-terminal-agy --tailscale`).
3. Enable the sidecar:

   ```bash
   even-terminal-agy sidecar install
   even-terminal-agy sidecar status
   ```

To disable and remove it cleanly:

```bash
even-terminal-agy sidecar uninstall
```
