export function containsCredentials(text) {
  return /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})\b|\bBearer\s+[A-Za-z0-9._~+\/-]{12,}|\b(?:password|passwd|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\s*[:=]\s*["']?[^\s"']{6,}/i.test(text);
}

export function safeToolContent(content) {
  let redacted = false;
  const result = (content ?? []).map((block) => {
    if (block.type === 'text' && containsCredentials(block.text)) {
      redacted = true;
      return { type: 'text', text: '[Tool output withheld: possible credentials.]' };
    }
    return block;
  });
  return { content: result, redacted };
}
