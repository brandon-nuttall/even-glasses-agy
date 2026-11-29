# Prior-art assessment (2026-11-29)

## Verdict

**NOT UNIQUE as a category.** A public project already combines an Antigravity CLI
backend with an Even Terminal-compatible HTTP/SSE host API:
[`karaage0703/xangi`](https://github.com/karaage0703/xangi) (repository created
2026-02-03, MIT, TypeScript). Its documented device-input API exposes
`/api/sessions`, `/api/info`, `/api/prompt`, `/api/events`, `/api/messages`,
`/api/status`, `/api/permission-response`, `/api/question-response` and
`/api/interrupt`, and Antigravity CLI is one of its selectable agent backends. Its
G2 companion is [`xangi-even-g2`](https://github.com/karaage0703/xangi-even-g2),
an Even Hub app plus bridge (its own transport, not the stock Even App Terminal
Mode pairing).

What is still narrow here is the **backend mechanism**: this bridge speaks
`agy acp` (ACP JSON-RPC over stdio, shipped with Antigravity CLI on 2026-11-04)
as a live, streaming session, and exposes that over the even-terminal wire with
on-glasses permission and elicitation handling. Treat this as a newer ACP-based
variant of an existing idea — not a first. An earlier survey reported no direct
match, but it missed `xangi`; this document supersedes that finding.

## Adjacent projects (not direct, but relevant)

| Project | What it actually bridges | Distinction |
| --- | --- | --- |
| [`@evenrealities/even-terminal`](https://www.npmjs.com/package/@evenrealities/even-terminal) | Defines the `/api` + SSE contract; official providers are `claude`, `claude-sync`, `codex` | No Antigravity/ACP provider |
| [`CocaKova/even-hermes`](https://github.com/CocaKova/even-hermes) | Shims `codex app-server` so Hermes Agent runs behind stock Even Terminal | Non-Claude/Codex precedent; no ACP |
| [`lallenlowe/even-terminal-pi`](https://github.com/lallenlowe/even-terminal-pi) | `pi --mode rpc` over the same even-terminal protocol and QR pairing | Agent is `pi`, not `agy`/ACP |
| [`Luc3as/even-g2-gsd-bridge`](https://github.com/Luc3as/even-g2-gsd-bridge) | Live HTTP/SSE server on :3456 speaking the even-terminal protocol to G2 | Agent is GSD-PI in tmux, not ACP |
| [`ViniciusSouza/even-terminal`](https://github.com/ViniciusSouza/even-terminal) | Reconstruction of the even-terminal protocol with a GitHub Copilot provider | Same wire, different backend; no ACP |
| [`nicholpt/g2-crossbar`](https://github.com/nicholpt/g2-crossbar) | G2 menu for coding agents in tmux, including Antigravity status | Own WebSocket app, not Terminal Mode |
| [`notmarkopadjen/muxway-glasses-even`](https://github.com/notmarkopadjen/muxway-glasses-even) | Even Hub G2 client for muxway panes, including Antigravity | tmux state, not `agy acp` |
| [`steventsvik/Tellurion`](https://github.com/steventsvik/Tellurion) | macOS terminal with G2 view and Antigravity tab status | Terminal panes, not the Terminal wire |
| [`pawaca/even-better`](https://github.com/pawaca/even-better) | even-terminal-compatible server mirroring Claude/Codex tmux panes | No Antigravity or ACP |
| [`greenfield-inc/Pane`](https://github.com/greenfield-inc/Pane) | Agent-agnostic terminal manager; Antigravity CLI and a G2 client exist nearby | Own protocol/app, not Terminal Mode SSE |
| [`wingk1314/even-g2-hermes`](https://github.com/wingk1314/even-g2-hermes) | Terminal Mode for Hermes | Different backend; author marks it deprecated |

Official references: [Even Terminal Mode](https://www.evenrealities.com/terminal) lists Claude Code and Codex only; the [Antigravity CLI changelog](https://antigravity.google/docs/changelog/) dates `agy acp` to 2026-11-04. No official Antigravity-to-Even integration was found.

## Method and limits

Surveyed via public GitHub search, the `even-realities` topic, the
`pangoleen/awesome-even-realities-g2` index, and web search, with direct
verification of `xangi`'s repository metadata, `docs/events.md` (device-input
API section), and the `xangi-even-g2` README. Because unauthenticated GitHub
code search was unavailable (HTTP 403), exact-string code search inside
`xangi` was not performed.
