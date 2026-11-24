# Next iterations

This document records planned work. Items here are not implemented yet.

## Persistent conversation sessions

### Goal

Keep useful context for each room and discussion in a Pi session, so the bot can continue a conversation without rebuilding all context on every request.

### Planned workflow

1. Identify the room and the discussion. A discussion is the thread root when the message is in a thread; otherwise it is the general room discussion.
2. Create or resume one Pi session for that room and discussion.
3. Add the new user request, the recent messages, and the attachment references to the session.
4. Store a short summary of decisions, open tasks, document references, and unresolved questions.
5. Reuse the session for the next request in the same room and discussion.

A session must never serve two rooms or two different thread roots.

### Compaction

- Check the session size once per day.
- Compact the session only when it exceeds 10 percent of the allowed model context window.
- Keep the system instructions, current decisions, open tasks, document index, and recent messages.
- Replace older detail with a summary. Preserve uncertainty and unresolved items.
- Do not compact across room or discussion boundaries.
- Record the compaction time and the reason in the session metadata.

### Safety requirements

- Apply the same credential detection and redaction as the current per-request context.
- Do not store provider credentials, chat tokens, or personal account data in a session.
- Do not copy content from another room or another thread.
- Expire sessions after a fixed idle period. Delete expired sessions.
- Keep the Docker isolation unchanged. Sessions stay inside the Pi container state.
- Fail closed if session state is corrupt: start a new session and report the reset.

### Acceptance criteria

- Two consecutive requests in the same thread use the same session.
- A request in another room or thread cannot read the first session.
- A daily check compacts only sessions above 10 percent of the context window.
- Compaction keeps decisions, open tasks, and document references.
- No credential-like text appears in session files or logs.

## Document workspace

### Current layout

Documents are stored outside the container in the host folder `rocketchat/homelab-bot/workspaces`. The container mounts this folder at `/workspaces`.

```text
/workspaces/
  <room>/
    general/
      downloaded/
      generated/
    thread-<thread-id>/
      downloaded/
      generated/
```

- `downloaded` holds attachments from the last 30 messages.
- `generated` holds files that the bot created or updated.
- Files in `generated` that change during a request are attached to the reply.
- The folder persists between requests. Only per-request transfer state is removed.

### Limits

- Maximum 5 attachments per request.
- Maximum 10 MB per file and 25 MB per request.
- Only approved image and document types are copied.
- Unsupported, oversized, or unavailable files are reported to the model.

### Follow-up work

- Add a retention policy for old documents.
- Add a searchable index of documents per room and discussion.
- Add a clear command for the user to list or remove stored documents.
- Add a migration step if the workspace layout changes.
