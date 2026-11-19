# Deployment and source ownership

## Canonical source

The canonical working copy is `~/MyDocuments/002-git/homelab-bot` on the development machine. GitHub stores the shared source at <https://github.com/TopNiz/homelab-bot>.

The previous Home Lab source path is a symbolic link to that working copy. It is not a second source tree. Historical Home Lab and Rocket.Chat notes remain outside this public repository.

## Existing server layout

The existing deployment root is `~/rocketchat/homelab-bot` on the bot server.

| Repository path | Deployed path |
| --- | --- |
| Top-level application `.mjs` files, excluding tests | `bridge/<filename>` |
| Production files in `isolation/` | `isolation/<relative-path>` |
| `homelab-bot.service` | `~/.config/systemd/user/homelab-bot.service` |
| Git checkout | `repository/` |
| Deployment verification record | `deployments/<YYYYMMDD>-git-<commit>/manifest.json` |

The systemd user service is `homelab-bot.service`. The Compose project is `homelab-bot-pi`, with `pi` and `provider` services.

Do not replace the deployment root with a source checkout. It also contains live credentials, persistent state, documents, sockets, and installed dependencies.

## Private configuration and build inputs

These existing inputs stay on the server and are deliberately excluded from Git:

- `config.json`: Rocket.Chat credentials and Pi launch paths.
- `state/`: persistent message-processing state.
- `workspaces/`, `pi-workspace/`, and `pi-exchange/`: documents and runtime work.
- `isolation/.env`: the pinned base-image reference used by Compose.
- `isolation/pi-runtime/`: the installed Pi 1.5.0 distribution.
- `isolation/pi-config/`: agent model and runtime settings.
- `isolation/skills/`: generated snapshots of external skills.
- `isolation/rpc/`: Unix sockets shared with the bridge.
- Docker volumes containing provider credentials and runtime state.

The current runtime uses the external skills `extract-text`, `write-html`, `md2pdf`, and `powerpoint`, plus the bot-specific `rocket-room` skill in this repository. `isolation/prepare-skills.py` prepares the external skill snapshot from a separately maintained skills checkout. Review that checkout and its licensing before redistribution. Unused browser-related files are retained as existing source, not as evidence that browsing is enabled.

The Dockerfile expects the installed runtime, agent configuration, and selected skill snapshots to exist in the build context. This migration preserves the existing inputs and images; it does not provision a new server or rebuild containers.

## Verify an existing deployment

Run this from a clean, committed checkout:

```bash
python3 scripts/verify-deployment.py <ssh-host>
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

## Future changes

1. Review and test a specific commit. Deploy the commit, not an uncommitted working tree.
2. Fetch that commit into the server checkout and preserve the previous deployed files and image IDs for rollback.
3. Copy only the production files in the mapping above. Never synchronize with `--delete` against the deployment root.
4. For bridge changes, obtain approval before restarting the bot user service.
5. For isolation changes, obtain approval before rebuilding and recreating the affected containers. Reuse the private configuration and secret volumes.
6. Verify service health, deployed source hashes, and bot behavior after activation. Obtain approval before posting diagnostic chat messages.

A future deployment that changes application code is a separate operation. The verification script does not apply or activate changes.
