# Running even-terminal-agy in a container

The image carries only the Node bridge. The Antigravity CLI stays authenticated
on the host. A small host service exposes `agy acp` through a private Unix
socket; the container connects through `AGY_ACP_SOCKET`. This keeps Google
login state out of the image and out of the container.

The bridge's own pairing config is still mounted read-only. It holds the Even
Terminal token, not the Google credential.

## Image (GHCR or local build)

Prebuilt multi-arch (`linux/amd64`, `linux/arm64`) images are published to GitHub Container Registry on each release:

```sh
docker pull ghcr.io/brandon-nuttall/even-terminal-agy:latest
```

Or build locally from source:

```sh
docker build -t even-terminal-agy:0.1.3 .
```

The multi-stage image compiles TypeScript during the build, installs production
dependencies only in the final layer, copies `dist/` and `agy-plugin/`, and runs
as uid/gid `1000`. The health endpoint is `GET /health` (unauthenticated).

## Host ACP socket service

Create a host unit that runs `socat` as the user who owns the authenticated
`agy` profile. Replace `/home/YOU` and the workspace path before use.

```ini
[Unit]
Description=Host-side authenticated ACP socket for even-terminal-agy
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=YOU
Group=YOU
Environment=HOME=/home/YOU
Environment=USER=YOU
Environment=LOGNAME=YOU
Environment=XDG_RUNTIME_DIR=/run/user/1000
Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus
Environment=PATH=/home/YOU/.local/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
WorkingDirectory=/home/YOU/workspace
ExecStartPre=/bin/mkdir -p /run/user/1000/even-terminal-agy
ExecStartPre=/bin/chmod 700 /run/user/1000/even-terminal-agy
ExecStart=/usr/bin/socat UNIX-LISTEN:/run/user/1000/even-terminal-agy/acp.sock,fork,mode=660,user=1000,group=1000 SYSTEM:"cd /home/YOU/workspace && exec /home/YOU/.local/bin/agy acp --disable-telemetry"
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

Then enable it:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now even-terminal-agy-acp.service
systemctl is-active even-terminal-agy-acp.service
```

Mount the **directory** that contains the socket, not the socket file itself.
A host service restart replaces the socket file; a file bind can leave the
container holding the old inode. The directory mount makes the new socket
visible without recreating the container.

## Example `docker run`

```sh
docker run -d --name even-terminal-agy \
  -u "1000:1000" \
  -e HOME=/home/YOU -e USER=YOU -e LOGNAME=YOU \
  -e AGY_ACP_SOCKET=/run/agy/acp.sock \
  -p <tailnet-ip>:3456:3456 \
  -v /run/user/1000/even-terminal-agy:/run/agy \
  -v /home/YOU/.even-terminal-agy/config.json:/config/config.json:ro \
  ghcr.io/brandon-nuttall/even-terminal-agy:latest \
  start --interface eth0 --port 3456 --no-qr \
    --config /config/config.json --cwd /home/YOU/workspace
```

A ready-to-edit compose example is in [`docker-compose.example.yml`](../docker-compose.example.yml).
It mounts the socket directory, sets `AGY_ACP_SOCKET`, and binds a specific host
address. It does not mount the `agy` binary or Antigravity credential files.

## Bind address

The bridge binds the address returned by its host-detection mode. Inside a bridge
network that address is the container's own Ethernet IP, not the host address you
want the phone to reach. Use `--interface eth0` to make the bind deterministic and
publish the host address with `-p <host-ip>:3456:3456` (or in compose `ports:`).
Binding `0.0.0.0` exposes a token-authenticated agent to every LAN segment — bind a
specific address instead, and front it with TLS/Tailscale for remote use.

With `--interface`, `/api/info` reports `extra.expose = "off"` rather than
`"tailscale"`; that field is informational, not part of the even-terminal pairing
contract. The pairing URL still carries the real host address and token.

## Verify

```sh
curl http://<host-ip>:3456/health
TOKEN=$(python3 -c 'import json,os;print(json.load(open(os.path.expanduser("~/.even-terminal-agy/config.json")))["token"])')
curl -H "Authorization: Bearer $TOKEN" http://<host-ip>:3456/api/info
```

A full REST/SSE prompt should return a `text_delta` from the live model and a
`result` with `success: true`. If a host socket restart happens while the
container is running, the first prompt immediately after restart may reconnect
on retry.

## Operational notes

- With `--no-qr`, the startup banner prints only the masked pairing token, not
  the full secret. Read the full token from your host `config.json` when pairing
  or calling the API directly, and still treat logs carefully before sharing.
- Env vars are baked at container creation. After changing anything in the config
  or environment, **recreate** the container (`docker compose … up -d --force-recreate`);
  `docker restart` keeps serving the old values.
- Token rotation is a config-file edit plus a recreate; the existing pairing URL
  stops working until the glasses are re-paired with the new URL.
- Keep the host socket directory mode `700` and socket mode `660`, owned by
  the user who runs the authenticated `agy` CLI.
