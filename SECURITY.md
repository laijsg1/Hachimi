# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Hachimi, please report it privately
instead of opening a public GitHub issue:

1. **GitHub Private Vulnerability Reporting** (preferred): use the "Report a
   vulnerability" button under the repository's **Security** tab.
2. **Email**: send details to `security@hachimi-agent.com`.

Please include a clear description of the issue, reproduction steps or a minimal
proof of concept, and the affected commit or version. We aim to acknowledge
reports within 72 hours and coordinate a fix before public disclosure.

## Security Model & Scope

Hachimi is designed around a self-hosted gateway and strict credential isolation:

- **Self-hosted gateway**: Your conversations, SQLite state, files, and
  Antigravity (`agy`) credentials stay on your own Mac or VPS.
- **Sandbox & execution isolation**: On macOS, agent execution uses Seatbelt
  confinement; on Linux VPS deployments, gateway, agent, router, and desktop
  services run under separate system users with AppArmor and nftables rules.
- **Vault & credential boundaries**: Secrets stored in the Vault are encrypted
  at rest and never exposed in plain text to model prompts. High-risk external
  writes require explicit user confirmation.
- **Optional Composio Broker**: Third-party SaaS OAuth connectors can be routed
  through a self-hosted or hosted `apps/composio-broker` instance.

See [docs/REPO_TRUST_RULES.md](./docs/REPO_TRUST_RULES.md) for the repository's
enforced architectural and security invariants.
