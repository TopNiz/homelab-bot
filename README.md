# Rocket.Chat configuration and customizations

This repository tracks the customizations for the Rocket.Chat workspace at <https://rocket.codimeo.com>. Its two main areas are Chain-IT branded design and the HomeLab Bot (Botty).

The goal is to keep customization decisions and source under version control, review changes before deployment, and preserve a clear rollback path. This is not a complete export of the live Rocket.Chat configuration.

## Repository layout

| Folder | Purpose |
| --- | --- |
| [`design/`](design/README.md) | Chain-IT design considerations, theme behavior, and design change procedures |
| [`bot/`](bot/README.md) | Botty source, tests, isolation definitions, and deployment documentation |
| [`pi-chat/`](pi-chat/README.md) | Separate Rocket.Chat Pi listener, per-room sessions, and native reset command |

The GitHub repository retains its existing name, `TopNiz/homelab-bot`. The local working copy and the Home Lab symbolic link are unchanged.

## Design

Preserve the Chain-IT identity while keeping Rocket.Chat readable in Light and Dark modes. See [design considerations](design/README.md) for the palette and the Light mode ivory-background trial.

The live custom CSS resides in Rocket.Chat's `theme-custom-css` setting. The current trial CSS is saved in [`design/custom.css`](design/custom.css), with its rollback location and validation recorded in the design README. Committing or pushing this repository does not update the live setting.

## Bot

Botty connects Rocket.Chat to a restricted Pi agent runtime. All existing bot-related repository content is under `bot/`, including its own README and documentation.

- [Bot overview and tests](bot/README.md)
- [Bot deployment and source verification](bot/docs/deployment.md)
- [Planned bot work](bot/docs/next-iterations.md)

The source reorganization does not change the production server layout, restart services, or deploy new code.

## Mandatory change tracking and deployment policy

**Required order: test, review, commit, push, verify GitHub, then deploy that exact commit.** This applies to bot code, design CSS, selected settings, and deployment configuration.

A request to deploy does not waive this rule. Never deploy an uncommitted or unpushed change, including a trial or hotfix. If commit/push authorization is missing, tests fail, the working tree is dirty, or GitHub cannot confirm the commit, stop before changing production and ask the operator. A file-hash record alone does not replace a pushed commit.

1. Make only the authorized changes. Run relevant tests and review the complete diff, including moves and new files.
2. Scan the staged content for credentials and private data. Keep rollback copies, browser data, and private settings outside Git.
3. With explicit operator approval, commit the reviewed changes and push without force. Do not include unrelated work.
4. Require a clean working tree and verify the exact commit against the live GitHub branch, not only a cached `origin/main`. For this repository, `git rev-parse HEAD` must match the commit returned by `git ls-remote origin refs/heads/main`.
5. With deployment approval, fetch that commit into the server checkout. Copy only approved production files from the committed snapshot, or apply only the committed design settings. Do not deploy files from a dirty working copy.
6. Back up the previous deployed files/settings and record their source commit or hashes before activation. For server image changes, commit and push the intended version/digest record before replacing the container.
7. Restart or rebuild only the approved component. Verify deployed file hashes or exact setting read-back against the pushed commit, then check service health.
8. Record the full deployed commit, deployed hashes, backup location, and test results. Keep private deployment manifests outside Git. Publish any later documentation changes through another reviewed commit and push.

If an urgent rollback is needed, obtain explicit approval and restore a previously deployed, pushed revision using the preserved backups. Never silently revert database migrations or publish private backup contents.

There is no automatic deployment configured in this repository. These are mandatory operator/agent gates, not an automated deployment tool. GitHub synchronization and live deployment remain separate operations. The earlier uncommitted deployments recorded below are historical deviations, not permitted precedents.

## Server upgrade: 20261122

With operator approval, Rocket.Chat was upgraded from 8.9 to the current stable `latest` image. The running public API reports version **9.0**. The official stable release reviewed was [9.0.0](https://github.com/RocketChat/Rocket.Chat/releases/tag/9.0.0).

- Image digest: `registry.rocket.chat/rocketchat/rocket.chat@sha256:ce4f33c7efc0f0cc672ed9c3de46d32d811a4b109df2247817d9a80ba283f415`.
- Server Compose file: `~/rocketchat/compose.yaml`; the image reference remains `latest` as requested. A future pull can select a different release.
- Private backup: `~/rocketchat/backups/20261122-080415-upgrade/` on the server. Contains the previous Compose file, image metadata, rollback image override, full MongoDB archive with oplog, and uploads archive. Archive gzip integrity and file hashes were checked; a restore rehearsal was not performed.
- Only Rocket.Chat was stopped and recreated. MongoDB 8.0 and bot services were not restarted. The existing anonymous uploads volume was preserved.
- The previous image was retained. Because a major upgrade can migrate the database, switching the image alone is not a guaranteed rollback. Review database restoration and obtain approval before restoring anything.

### Release changes reviewed

- Authentication: LDAP, SAML, and Custom OAuth now require a premium plan; several legacy OAuth providers were removed. Local password login and supported built-in providers remain available. Before upgrade, two active administrators had local password credentials; LDAP and SAML were disabled. Fresh interactive login still needs operator testing.
- APIs: deprecated raw `query` and `fields` parameters, the `/ufs` download route, and many deprecated DDP methods were removed. Bot source uses named REST parameters and `/file-upload/`, not those removed interfaces. Its internal JavaScript `query` option is a URL-parameter container, not the removed raw MongoDB query parameter.
- Integrations: webhook scripts no longer use Babel. Legacy federation/Matrix, WebDAV, Gravatar integration, and other obsolete settings were removed. No replacement features were enabled as part of this upgrade.
- User data and messaging: phone fields migrate to a `phones` array; long-message parsing defaults changed; notification, permission, and message-rendering fixes were included. These were reviewed from the release notes, not all exercised in production.
- UI and platform: redesigned profile views, composer improvements, optional native calls/federation, Node.js 24 images, and database index changes. These may need feature-specific tests if used.

### Completed checks

- Public API ready on version 9.0; retained administrator API authentication works.
- Existing browser session reopened the private room and rendered its history without a fresh login.
- Custom CSS and both footer settings exactly match the saved design files. Light mode retains a white conversation, `#EEE8E5` navigation, and the correct loaded logo. The update banner is absent.
- Actual Botty credentials passed identity, subscriptions, private-room info, members, and history reads. An existing attachment downloaded successfully.
- `subscriptions.get` requires its normal parameters: an exploratory call with an unsupported `count` was rejected, while the bot's parameter-free call passed.
- All 139 local bot tests passed. These are source tests, not proof of live AI generation or file upload compatibility.
- Bot bridge remains active with zero service restarts; Pi and provider containers remain healthy. Five transient poll failures occurred during the outage, with none after service recovery in the inspected interval. Server logs showed startup completed and no fatal or unhandled-rejection indicators.

### Pending interactive tests

1. Fresh sign-in and any external login provider actually used.
2. Actual Light, Dark, and Auto theme switching; room search, threads, mentions, and profile controls.
3. Bot-generated document upload round trip. Live ping, AI reply, and reading an uploaded text file passed in the approved test below.
4. File types other than the tested plain-text attachment.
5. Calls, notifications, apps, and integrations actually used. Email test dispatch requires separate explicit confirmation.

The initial upgrade checks created no diagnostic chat messages or uploads. No bot code was changed, and no Git commit or push was made.

### Approved live tests: 20261123

The operator then approved live test messages and a small file upload in the existing private `bot-test` room. Tests used `rocket-admin-bot`, not the operator's account.

- `@botty ping`: passed; Botty returned `Pong!`.
- Uploaded and confirmed `20261123-082603-rocketchat-upgrade-test.txt` in the test thread. Downloaded bytes exactly matched the uploaded file.
- AI attachment check: the first reply did not return the file marker. Inspection showed that the uploaded file message had an empty caption, and the existing `scopedMessages` filter excludes messages whose `msg` is empty. The file was therefore not copied into the test inbox. Deployed `worker.mjs` and `ai.mjs` hashes matched the unchanged local source.
- Added a caption to the test sender's own file message and retried once. Botty returned the expected `CHECK=rocket-chat-9-attachment-ok` line from the uploaded file. AI generation, thread replies, file retrieval, and file reading passed with a caption.
- Test thread root: `sz9Pfedk9iYke9AvW`. Test messages and the file remain in the room for review. No email was sent.

Following the operator's request, the bot source now retains file-only messages and adds bounded, redacted filenames to history. This also lets supported attachments reach the existing collection pipeline. Four regression tests cover file-only history. Upload IDs remain the identity: distinct IDs keep distinct workspace files, including identical uploads. Matching SHA-256 fingerprints among the current request's attachments produce `identicalToFileIds` metadata, with AI instructions to mention identical contents and distinguish the uploads by filename and ID. Four additional tests cover this behavior; all 147 local tests pass. No content-based file merging or cleanup was implemented.

### Bot deployment: 20261124

With operator approval, deployed only `bot/ai.mjs` and `bot/media.mjs` to the server's existing `bridge/` directory and restarted `homelab-bot.service` once. The duplicate deployment request did not cause a second deployment.

- Backup and manifest: `~/rocketchat/homelab-bot/deployments/20261124-104221-attachment-context/` on the server.
- Deployed `ai.mjs` SHA-256: `9e14fddd4859edef49a3d484e2242011e835b507f0b690ff92c12356a51d9f1c`.
- Deployed `media.mjs` SHA-256: `ed28447a9c0bd61524afe696710fb98530e2217eaf4f2b3cfb1bb542b6e9ced0`.
- Before replacement, live files matched the reviewed baseline. Staged syntax checks and deployed hash checks passed. Previous source files are preserved in the deployment directory.
- All 147 local tests passed again before deployment. After restart, the startup event appeared, no bot errors appeared in the checked interval, and Botty identity and subscriptions API reads passed.
- Rocket.Chat, MongoDB, Pi, and provider container IDs were unchanged. No workspace documents or credentials were modified.
- This deployment used the tested uncommitted local files, recorded by their exact hashes, rather than the normal commit-first procedure. No Git commit or push was authorized or performed.
- No new live chat tests or uploads were created during deployment. Live AI validation of captionless files and matching-content notices remains pending.

## Private configuration

Keep credentials, private settings exports, chat history, runtime state, and browser profiles outside Git. Do not export all Rocket.Chat settings into this repository. Only explicitly selected, reviewed customization settings belong here.
