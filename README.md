# Hachimi

[English](./README.md) | [简体中文](./README.zh-CN.md)

Hachimi is a self-hosted personal AI assistant and agent workbench powered by
[Antigravity CLI (`agy`)](https://antigravity.google/), with unified native
clients across **macOS**, **iPhone**, and **Web**.

You keep a single continuous assistant conversation while Hachimi dispatches
background tasks, manages isolated task threads, runs scheduled routines and
reminders, connects external apps, and gives you a live cloud desktop or
built-in browser when human takeover is needed.

> **Downloads & Links**:
> - **iOS App (US App Store)**: [App Store](https://apps.apple.com/us/app/hachimi-agent/id6845646582)
> - **macOS App (Apple Silicon, signed & notarized)**: [GitHub Releases](https://github.com/laijsg1/Hachimi/releases/latest)
> - **Website**: [hachimi-agent.com](https://hachimi-agent.com)

<p align="center">
  <img src="./docs/assets/hachimi-demo.gif" alt="Hachimi Agent Demo — 24/7 personal AI agent for Google Antigravity (agy) & Gemini 4" width="100%" />
</p>

---

## Highlights

- **One assistant, many background threads**: Talk in one primary timeline while
  Hachimi spins up scoped worker threads, tracks progress, and surfaces concise
  check-ins without flooding you with prompts.
- **Local Mac or Always-On VPS**: Run the gateway directly inside the macOS
  desktop app, or provision an Ubuntu/Debian VPS with guided setup, automatic
  HTTPS (domain-free public IP certs, custom domain, or Tailscale Serve/Funnel),
  and multi-device pairing.
- **Sandboxed execution & secret isolation**: Uses macOS Seatbelt or Linux
  AppArmor + nftables + dedicated service users, with an encrypted Vault and
  explicit confirmation for irreversible external actions.
- **Proactive routines & reminders**: Cron schedules, one-shot reminders,
  zero-token heartbeat pre-checks, and ambient source monitoring.
- **Live takeover**: Built-in browser screencast or cloud desktop (noVNC) for
  logins, 2FA, and interactive web workflows.
- **Bilingual UI**: Full English and Simplified Chinese (`zh-CN`) interface
  across web, macOS, iOS, and server notices.

---

## Architecture

```text
  macOS (Tauri) / iOS (Capacitor) / Web UI  (apps/web)
                     │
             HTTPS / WebSocket
                     │
                     ▼
        Self-Hosted Gateway (apps/server)
          ├── SQLite state & encrypted Vault
          ├── Proactive scheduler (Cron / Reminders / Heartbeat)
          ├── ACP Router & Sandboxed Workers ──► Antigravity CLI (agy)
          ├── Optional Composio Broker ──► Third-party apps (apps/composio-broker)
          └── Optional STT Broker / BYOK ──► Streaming voice-to-text (apps/stt-broker)
```

### Monorepo Layout

| Path | Description |
| --- | --- |
| `packages/protocol/` | Shared TypeScript protocol types and Zod schemas (zero runtime platform deps) |
| `apps/web/` | React + Vite frontend (`framework/` platform layer + `product/` UI) & Capacitor iOS project |
| `apps/desktop/` | Tauri v2 macOS desktop wrapper and bundled local gateway |
| `apps/server/` | Node 24 HTTP/WebSocket gateway, SQLite store, ACP executor, push & proactive engine |
| `apps/composio-broker/` | Optional Cloudflare Worker / Node OAuth broker for third-party app connectors |
| `apps/stt-broker/` | Optional Cloudflare Worker / Node streaming AI speech-to-text broker |
| `deploy/` | Linux VPS provisioning scripts, systemd units, AppArmor profile, and Caddy configs |
| `skills/` | Agent skills (including `hachimi-deploy` for automated VPS & local Linux deployment) |
| `docs/spec/` | TLA+ formal specifications for resident router, worker session cache & privacy, and cloud desktop / browser fencing |
| `tools/` | `fake-agy` ACP test double, `hachimi-ctl` isolated runner, repo guards, and eval harness |

---

## Prerequisites

- **Node.js** `^24.11.0`
- **pnpm** `10.33.2` (via Corepack or standalone)
- **Rust** (stable toolchain, required for building the Tauri macOS desktop app)
- **Antigravity CLI (`agy`)** for running real agent sessions

---

## Quick Start (From Source)

```bash
git clone https://github.com/laijsg1/Hachimi.git
cd Hachimi
pnpm install --frozen-lockfile
```

### Run Verification Suite

```bash
# Install Chromium shell for Playwright E2E (first time only)
pnpm setup:browsers

# Typecheck, lint, dependency boundaries, unit tests, builds, scenarios, and E2E
pnpm verify
```

### Run the macOS Desktop App in Dev Mode

```bash
pnpm --filter @hachimi/desktop dev
```

### Deploy with Your AI Agent (Recommended)

Hachimi ships an official Agent Skill ([`skills/hachimi-deploy/SKILL.md`](./skills/hachimi-deploy/SKILL.md)) that guides your coding agent (Claude Code, Codex, Cursor, Antigravity, etc.) through preflight checks—including **Google / Antigravity / Gemini reachability**—installation, HTTPS setup, and device pairing:

| Priority & Scenario | Recommended Path |
| --- | --- |
| **1. Public Linux VPS** *(Recommended)* | **Domain-free public IP HTTPS** via Let's Encrypt short-lived IP certs (custom domain HTTPS also supported) |
| **2. No VPS — Local macOS** | Install the native macOS app to try locally first ([hachimi-agent.com/download/mac](https://hachimi-agent.com/download/mac)) |
| **3. No VPS — Local Linux** | Local install + **Tailscale HTTPS reverse proxy** (`*.ts.net`) |

Install the skill or paste the prompt below directly to your agent:

```bash
# Option A: Install via Skills CLI
npx skills add laijsg1/Hachimi --skill hachimi-deploy
```

```text
# Option B: Paste directly into your AI agent
Please follow https://raw.githubusercontent.com/laijsg1/Hachimi/main/skills/hachimi-deploy/SKILL.md
to deploy Hachimi to my Linux VPS (or local Linux machine).
Check Google/Gemini reachability first, set up HTTPS, and return the owner pairing code.
```

For manual VPS setup steps, see [docs/ACCEPTANCE_GUIDE.md](./docs/ACCEPTANCE_GUIDE.md) and [deploy/](./deploy/).

---

## Documentation

- [Product Roadmap (中文)](./docs/ROADMAP.md) — product vision, design principles, and upcoming milestones
- [Feature Map](./docs/FEATURE_MAP.md) — user flows, entry points, and test coverage
- [Acceptance & Deployment Guide](./docs/ACCEPTANCE_GUIDE.md) — local playground, VPS setup, and verification
- [Repository Trust Rules](./docs/REPO_TRUST_RULES.md) — dependency boundaries and security guards
- [Evaluation Charter](./docs/EVAL_CHARTER.md) — eval regression gates, safety redlines, and meta-evaluation criteria
- [Composio Broker Guide](./apps/composio-broker/README.md) — optional Cloudflare Worker / VPS OAuth broker
- [Security Policy](./SECURITY.md) — vulnerability reporting and threat model

---

## Acknowledgments & License

Hachimi is released under the [MIT License](./LICENSE).
See [NOTICE](./NOTICE) for third-party attributions (including **Happy Coder**, **nanobot**, and **prompt-kit**).
