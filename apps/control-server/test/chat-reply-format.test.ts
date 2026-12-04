import { describe, expect, it } from "vitest";

import { formatChatPlainText } from "../src/domain/chat-reply-format.js";

describe("formatChatPlainText", () => {
  it("strips Markdown headings, bullets, emphasis, code fences, and blockquotes", () => {
    const markdown = [
      "### 无线鼠标推荐 ##",
      "",
      "> 以下为综合性价比推荐：",
      "",
      "- **罗技 G304**：稳定 `2.4G` 无线连接",
      "+ __雷蛇巴塞利斯蛇__：适合*中大手*用户",
      "1. ~~已停产型号~~ 保留当前在售款",
      "---",
      "```json",
      '{"mode": "sample_key_name"}',
      "```",
      "",
      "参考 [评测详情](https://example.com/review) 与 [https://example.com](https://example.com)",
    ].join("\r\n");

    expect(formatChatPlainText(markdown)).toBe(
      [
        "无线鼠标推荐",
        "",
        "以下为综合性价比推荐：",
        "",
        "• 罗技 G304：稳定 2.4G 无线连接",
        "• 雷蛇巴塞利斯蛇：适合中大手用户",
        "1. 已停产型号 保留当前在售款",
        '{"mode": "sample_key_name"}',
        "",
        "参考 评测详情 (https://example.com/review) 与 https://example.com",
      ].join("\n"),
    );
  });

  it("preserves snake_case identifiers and collapses excess blank lines", () => {
    expect(formatChatPlainText("变量 foo_bar_baz 与 a*b*c。\n\n\n\n结束")).toBe(
      "变量 foo_bar_baz 与 a*b*c。\n\n结束",
    );
  });
});
