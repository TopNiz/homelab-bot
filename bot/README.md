# HomeLab Bot (Botty)

This folder contains the bot component of the [Rocket.Chat customization repository](../README.md). Paths below are relative to `bot/` unless stated otherwise.

A Rocket.Chat bot that runs a Pi coding agent through a restricted container runtime. The selected AI provider is DeepSeek, using `deepseek-flash`.

```text
Rocket.Chat REST API
  -> Node.js bridge
  -> Pi RPC over a Unix socket
  -> isolated Pi container
  -> credential relay
  -> DeepSeek
```

## Source layout

| Path | Purpose |
| --- | --- |
| `worker.mjs` | Room discovery, message routing, and reply delivery |
| `ai.mjs` | Conversation preparation and input/output safety checks |
| `pi-rpc.mjs` | Pi process control, RPC commands, and completion deadlines |
| `media.mjs`, `exchange-client.mjs` | Attachment and generated-file exchange |
| `room-service.mjs` | Request-scoped access to Rocket.Chat room data |
| `isolation/` | Container definitions, runtime, provider relay, and isolation rules |
| `isolation/bot-skills/rocket-room/` | Bot-specific room skill |
| `homelab-bot.service` | Existing systemd user-service configuration; adapt paths before reuse |
| `scripts/verify-deployment.py` | Read-only comparison of committed source with a deployment |
| `docs/next-iterations.md` | Planned work, not implemented behavior |
| `setup.py` | Retired Docker provisioning helper; not the current deployment entry point |

The bridge runs as a systemd user service. The Pi container has no external network interface. A separate provider container holds the AI credential and forwards approved requests. The agent has an explicit tool and skill allowlist.

The bot answers local `ping` requests without AI. Other requests require a mention, except in rooms containing only the bot and one other member. The bridge applies room membership checks and limits the conversation and attachment context sent to the agent.

## File-only history

When building context for a later request, the bot retains file-only messages and supplies their filenames even if the upload has no caption. Filenames are deduplicated, limited to five per message, truncated to 160 characters, and checked for credential-like text before truncation.

Room and thread boundaries, history limits, and credential redaction still apply. Supported attachments use the existing download pipeline; unsupported files can still be identified by filename. A file-only message does not trigger an automatic bot reply.

## Upload identity and matching contents

Rocket.Chat file IDs identify distinct uploads. The same ID reuses its existing cached download within the same room and thread. Different IDs keep separate workspace files, even if their filenames and contents match. Files are not merged by content.

The bridge compares verified SHA-256 fingerprints for the attachments supplied to the current request. Matching files carry `identicalToFileIds` metadata. The AI instructions require it to mention matching contents in its answer and distinguish those uploads by filename and file ID. Cached files retain this metadata on later requests without another download.

Comparisons cover only successfully collected attachments in the current room/thread and request limits. An absent match does not prove a file differs from every document in the workspace. Existing files, including legacy copies and modified downloads, are not deleted or overwritten by this change.

The file-only history and matching-content changes passed all 147 local tests and were deployed on 20261124 with operator approval. Only the bridge's `ai.mjs` and `media.mjs` changed, and only the bot user service was restarted. File hashes, startup, identity, and subscriptions were verified. No new diagnostic messages were posted during this deployment; live AI validation of these changes remains pending. See the deployment record in the [repository README](../README.md).

## Tests

Use Node.js 24 with its built-in SQLite support. No npm dependency installation is needed for the source tests.

From the repository root:

```bash
cd bot
node --test *.test.mjs isolation/*.test.mjs
```

## Deployment

See [docs/deployment.md](docs/deployment.md) for the existing deployment layout, dependency boundaries, and source verification procedure.

This repository contains application source, tests, and deployment definitions. It does not contain production credentials, chat history, documents, browser sessions, downloaded skill snapshots, or an installed Pi distribution. A fresh checkout alone is not a fully provisioned bot.

## Security

- Keep Rocket.Chat and provider credentials outside Git.
- Never commit private `config.json`, `.env`, provider secret volumes, or Pi authentication files.
- Keep persistent state, room documents, and browser data outside Git.
- Do not run `setup.py` to provision the current architecture.
- Review deployment changes before applying them. Rebuild or restart services only with operator approval.
- Email dispatch requires explicit user confirmation.
