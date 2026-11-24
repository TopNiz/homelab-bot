# Deployment and source ownership

## Canonical source

The canonical working copy is `~/MyDocuments/002-git/homelab-bot` on the development machine. GitHub stores the shared source at <https://github.com/TopNiz/homelab-bot>.

The previous Home Lab source path is a symbolic link to that working copy. It is not a second source tree. Bot source now lives under `bot/`; design considerations live under `design/`. The repository covers Rocket.Chat design and bot customizations, although its existing GitHub name remains `homelab-bot`. Historical Home Lab and Rocket.Chat notes remain outside this public repository.

## Existing server layout

The existing deployment root is `~/rocketchat/homelab-bot` on the bot server.

| Repository path | Deployed path |
| --- | --- |
| Application `.mjs` files in `bot/`, excluding tests | `bridge/<filename>` |
| Production files in `bot/isolation/` | `isolation/<relative-path>` |
| `bot/homelab-bot.service` | `~/.config/systemd/user/homelab-bot.service` |
| Git checkout | `repository/` |
| Deployment verification record | `deployments/<YYYYMMDD>-git-<commit>/manifest.json` |

The systemd user service is `homelab-bot.service`. The Compose project is `homelab-bot-pi`, with `pi` and `provider` services.

Moving source into `bot/` does not move deployed files or change service paths. Never run the repository Compose file against production without adapting its local bind paths and providing the private build inputs.

Do not replace the deployment root with a source checkout. It also contains live credentials, persistent state, documents, sockets, and installed dependencies.

## Private configuration and build inputs

These existing inputs stay on the server and are deliberately excluded from Git. Paths in this list are relative to the server deployment root, not the repository root:

- `config.json`: Rocket.Chat credentials and Pi launch paths.
- `state/`: persistent message-processing state.
- `workspaces/`, `pi-workspace/`, and `pi-exchange/`: documents and runtime work.
- `isolation/.env`: the pinned base-image reference used by Compose.
- `isolation/pi-runtime/`: the installed Pi 1.5.0 distribution.
- `isolation/pi-config/`: agent model and runtime settings.
- `isolation/skills/`: generated snapshots of external skills.
- `isolation/rpc/`: Unix sockets shared with the bridge.
- Docker volumes containing provider credentials and runtime state.

The current runtime uses the external skills `extract-text`, `write-html`, `md2pdf`, and `powerpoint`, plus the bot-specific `rocket-room` skill in this repository. `bot/isolation/prepare-skills.py` prepares the external skill snapshot from a separately maintained skills checkout. Review that checkout and its licensing before redistribution. Unused browser-related files are retained as existing source, not as evidence that browsing is enabled.

The Dockerfile expects the installed runtime, agent configuration, and selected skill snapshots to exist in the build context. This migration preserves the existing inputs and images; it does not provision a new server or rebuild containers.

## Verify an existing deployment

Run this from a clean, committed checkout:

```bash
python3 bot/scripts/verify-deployment.py <ssh-host>
```

The script compares SHA-256 hashes of the committed production source with server files. It does not read credentials, modify files, start an agent, send a chat message, or restart services. SSH must already trust the host and support non-interactive authentication.

## Source migration

1. Run the tests and inspect the files staged for Git.
2. Check staged source for secrets before committing or publishing.
3. Push the reviewed commit to GitHub.
4. Clone the public repository into the new `repository/` directory on the bot server.
5. Verify the checkout against the existing deployed source.
6. Record the verified commit and file hashes under `deployments/`.

If all production files are identical, no application overwrite, image rebuild, or restart is needed. The record identifies the commit matching the deployed source; it is not proof that containers were rebuilt from that commit.

## Mandatory deployment gates

Follow the [repository deployment policy](../../README.md#mandatory-change-tracking-and-deployment-policy): **test, review, commit, push, verify GitHub, then deploy that exact commit**.

Do not deploy dirty or unpushed source, even for a trial or hotfix. Deployment approval is not permission to bypass commit/push approval. If approval, a clean tree, successful tests, or remote commit verification is missing, stop and ask before touching production.

1. Review the entire change, run `node --test *.test.mjs isolation/*.test.mjs` from `bot/`, and scan staged content for secrets.
2. With approval, commit and push. From the repository root, require a clean `git status --porcelain` result and verify that `git rev-parse HEAD` equals the live `git ls-remote origin refs/heads/main` commit. A cached remote-tracking ref is insufficient.
3. Fetch the pushed commit into the server's `repository/` checkout. Require a clean server checkout at that exact commit. Source production files from that checkout, never an uncommitted local tree.
4. Preserve previous deployed files and image IDs for rollback. Record the full source commit, source paths, destination paths, and expected hashes in a private `deployments/<YYYYMMDD>-git-<commit>/manifest.json` record. Use a unique dated suffix if that record already exists; do not overwrite deployment history.
5. Copy only the approved production files in the mapping above. Never synchronize with `--delete` against the deployment root. Keep credentials, documents, runtime inputs, and state untouched.
6. For bridge changes, obtain approval before restarting the bot user service. For isolation changes, obtain approval before rebuilding and recreating affected containers; reuse private configuration and secret volumes.
7. Verify service health and deployed source hashes against the pushed commit. Use the read-only verification script from a clean committed checkout for the full production source comparison. It does not itself verify GitHub synchronization.
8. Record validation results without secrets. Obtain separate approval before diagnostic chat messages, uploads, or email dispatch.

Deployments made from uncommitted source before this policy was clarified remain historical deviations. A later matching commit can identify their content, but cannot retroactively make them commit-first deployments. Hash verification alone never authorizes a future deployment.

The verification script does not apply, activate, commit, or push changes.
