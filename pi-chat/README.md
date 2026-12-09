# Rocket.Chat Pi listener

This component tracks `rocket-chat-pi-bot.service` on `mac-server-ubuntu-1`. It is separate from Botty (`homelab-bot.service` and `bot/`). It keeps the existing Rocket.Chat account, `rocket-admin-bot`, and does not change Botty, Rocket.Chat, or MongoDB service configuration.

## Reply rules

The bot uses Rocket.Chat's membership and structured mention data, not text that merely resembles a mention. It ignores its own messages, messages from bots, system events, and encrypted rooms it cannot read.

| Room | When the bot replies |
| --- | --- |
| One-to-one DM with the bot | Any workspace user can start a DM. No mention is needed. |
| Joined private room with exactly the bot and one other member | No mention is needed. Offline members still count. |
| Joined private room with more members | The message must explicitly mention `@rocket-admin-bot`. |
| Joined public channel, including `#general` | The message must explicitly mention `@rocket-admin-bot`. The bot no longer replies to every message in `#general`. |

## Pi sessions

The listener keeps one active Pi session per Rocket.Chat room. It resumes that session after a restart. It does not import historical Rocket.Chat messages. It sends only messages that match the reply rules, including the sender's chat name, to Pi's configured AI provider. A private room or DM is not private from the configured provider or the server operator.

The listener never shares a session between rooms. It starts a fresh context when it detects a change in a private room's membership or a change in room type. It checks access again before delivering an AI reply. Tools, skills, extensions, prompt templates, and project context discovery stay disabled. Store sessions under a service-owned directory readable only by the service account. Keep session files, configuration, and chat data out of Git.

## Start a new conversation

Run `/new-bot-session` in a room that includes the bot. Rocket.Chat runs the command through the companion private app in [`slash-app/`](slash-app/). The app checks membership and queues the reset. The listener reads that queue through an authenticated endpoint restricted to `rocket-admin-bot`. The command does not create a public chat message or send text to Pi.

The listener resets the active session for that room only. In a shared room, the reset affects everyone in the room. The next accepted message starts a new Pi session. Previous session files remain on disk. The bot does not expose them through chat. Session recall, manual compaction, and retention controls are out of scope.

## Online status and listener health

The listener opens an authenticated Rocket.Chat WebSocket after a successful poll and a Pi credential check. Rocket.Chat shows the bot as online while that connection is live. The listener does not set a permanent status. If it stops, loses the connection, or stops making progress, Rocket.Chat shows it as offline after detecting the disconnect. A failed room poll or Pi reply also makes the listener disconnect. A later successful Pi reply can restore readiness after a model failure.

The green dot is not a continuous test of the AI provider. The listener does not send periodic model prompts. Another client signed in as the bot can affect its status independently.

## Deployment and test plan

1. Review and test source in this repository. Commit and push, then verify the exact GitHub commit before deploying it.
2. Record the current service files and keep a private rollback copy. Reuse its provider and Rocket.Chat configuration without copying credentials into Git.
3. Deploy the reviewed listener and slash-command integration. Restart only `rocket-chat-pi-bot.service`.
4. Check service health and the slash-command registration. Exercise routing, persistence, reset, and room isolation in automated tests. For live message tests, use a separate authorized Rocket.Chat account and a private DM or test room. Do not post test messages in `#general`.

From `pi-chat/`, run `python3 -B -m unittest -v`. The listener uses Python's standard library for messaging and the server's existing `websocket-client` package for presence. The slash-command tests and packager use Bun to compile the App to CommonJS. Run `python3 -B slash-app/package_app.py > /path/to/pi-session-reset.zip` to build the private Apps-Engine package. Install it through Rocket.Chat app administration. The listener takes the existing `RC_URL`, `RC_USER_ID`, `RC_AUTH_TOKEN`, `PI_PROVIDER`, and `PI_MODEL` environment settings. Set `RC_RESET_PATH=/api/apps/public/192680a1-2db1-44ed-ace5-18188a11b581/resets` and use `--pi-bin` to select the installed Pi executable. `--check` verifies live API access without posting a message or starting a model run.
