# HiveMind Gateway

The private Mac door for [HiveMind](https://github.com/Ameer-Jamal/HiveMind). It can expose memory, dispatch, snooze, and any other local tool you explicitly allow.

# Gateway

Private, self-hosted MCP gateway that lets your personal Muse call selected Mac tools over a private Tailscale connection. This repository is a sanitized source snapshot; it is separate from the running installation and contains no live configuration or credentials.

## What it does

- Exposes reviewed tool allowlists for HiveMind memory, dispatch, and snooze, plus any other local tool you allow, such as RelayOps or RepoLens.
- Supports read-only, local approval, and direct execution modes.
- Persists write receipts before execution; uncertain operations are never automatically replayed.
- Preserves dispatcher task ownership and refuses conflicting patch application.
- Reuses downstream MCP connections and supervises recovery without replaying writes.
- Binds only to loopback or a verified local Tailscale address, with bearer authentication.

This is **Muse → Mac**, not an inbound personal Muse API. The separate dispatcher Muse POC uses the official paired Linux Gadget CLI for the opposite direction.

## Set up

Python 3.11+ and Tailscale are required. Install the downstream projects you intend to expose first.

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
cp config.example.json config.mac.json
```

Edit the ignored `config.mac.json` with actual executable paths, arguments, and reviewed tools. The example starts read-only. Use the correct server arguments for your installed versions. It contains placeholder paths and cannot run unchanged.

```sh
.venv/bin/python gateway.py
```

Direct startup defaults to loopback. To supervise the private Tailscale listener on a Mac, run `./start-gateway.sh`. The supervisor holds a process-scoped AC-power sleep assertion while running; it does not prevent explicit sleep, lid closure or shutdown.

The gateway generates its bearer token under `~/.config/muse-mac-gateway/token` (mode 0600). Deliver it through your existing secure pairing process, never in chat, command arguments, source, or logs. Write receipts live under `~/.local/share/muse-mac-gateway/`. Keep both directories private and outside Git.

Supported overrides: `GATEWAY_HOST`, `GATEWAY_PORT`, `GATEWAY_CONFIG`, `GATEWAY_TOKEN_FILE`, `GATEWAY_APPROVAL_DB`, `GATEWAY_REVIEW_PORT`, and `GATEWAY_OPEN_REVIEW`. The supervisor selects the local Tailscale address and uses `config.mac.json`.

Use `/health` for authenticated health checks and `/mcp/SERVER_NAME` for Streamable HTTP MCP. See `client/http_client.py --help` for the client, including supported private Muse tunnel proxy routing. Do not disable certificate or authentication checks to connect.

## Tests

```sh
.venv/bin/python -m unittest discover -s tests -v
```

Tests use synthetic tools and temporary state. They do not invoke real coding agents, send messages, create personal notes, or publish changes. Live benchmark scripts, local screenshots, operational handoffs, historical backups, tokens and configuration are deliberately excluded.
