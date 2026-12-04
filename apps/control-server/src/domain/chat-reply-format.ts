/**
 * Converts Markdown-formatted AI responses into clean plain text suitable for desktop WeChat.
 *
 * Keeps ordered lists (`1. `), normalizes bullet markers (`• `), removes raw Markdown tokens
 * (`**`, `###`, code fences, blockquotes, inline backticks), and preserves snake_case identifiers.
 */
export function formatChatPlainText(raw: string): string {
  const normalized = raw.replace(/\r\n?/gu, "\n");
  const lines = normalized.split("\n");
  const formattedLines: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^(?:```|~~~)/u.test(trimmed)) {
      continue;
    }
    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/u.test(rawLine)) {
      continue;
    }

    let line = rawLine.replace(/^\s*>\s?/u, "");
    line = line.replace(/^\s*#{1,6}\s+(.*?)\s*#*$/u, "$1");
    line = line.replace(/^(\s*)[-*+]\s+/u, "$1• ");
    line = stripInlineMarkdown(line).replace(/[ \t]+$/u, "");
    formattedLines.push(line);
  }

  const collapsed = formattedLines
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  return collapsed.length > 0 ? collapsed : normalized.trim();
}

function stripInlineMarkdown(line: string): string {
  return line
    .replace(/!\[([^\]]*)\]\(([^)]+)\)/gu, (_match, alt: string) => alt.trim())
    .replace(/\[([^\]]+)\]\(([^)]+)\)/gu, (_match, label: string, url: string) => {
      const cleanLabel = label.trim();
      const cleanUrl = url.trim();
      return cleanLabel === cleanUrl ? cleanLabel : `${cleanLabel} (${cleanUrl})`;
    })
    .replace(/`([^`\n]+)`/gu, "$1")
    .replace(/\*\*([^*\n]+)\*\*/gu, "$1")
    .replace(/__([^_\n]+)__/gu, "$1")
    .replace(/~~([^~\n]+)~~/gu, "$1")
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?=[^\w*]|$)/gu, "$1$2");
}
