import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AnthropicProvider } from "./anthropic";
import type { PreparedPrompt } from "../types";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

describe("Anthropic image attachments", () => {
  test("tool results and user messages carry local images as base64 image blocks", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "jsx-ai-img-")), "shot.png");
    writeFileSync(file, PNG);
    const prepared: PreparedPrompt = {
      system: "s",
      messages: [
        { role: "user", content: "look", attachments: [{ type: "image", path: file }] },
        { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "view_image", args: {} }] },
        { role: "tool", toolCallId: "t1", toolName: "view_image", content: "attached", attachments: [{ type: "image", path: file, mimeType: "image/png" }] },
      ],
    } as PreparedPrompt;
    const body = new AnthropicProvider().buildRequest(prepared, "claude-sonnet-5-5", "key").body as any;
    const user = body.messages[0].content;
    expect(user[0]).toEqual({ type: "text", text: "look" });
    expect(user[1].type).toBe("image");
    expect(user[1].source).toEqual({ type: "base64", media_type: "image/png", data: PNG.toString("base64") });
    const result = body.messages[2].content[0];
    expect(result.type).toBe("tool_result");
    expect(result.content[0]).toEqual({ type: "text", text: "attached" });
    expect(result.content[1].source.data).toBe(PNG.toString("base64"));
  });

  test("a tool result without attachments stays a plain string", () => {
    const body = new AnthropicProvider().buildRequest({ system: "s", messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "x", args: {} }] },
      { role: "tool", toolCallId: "t1", toolName: "x", content: "ok" },
    ] } as PreparedPrompt, "claude-sonnet-5-5", "key").body as any;
    expect(body.messages[2].content[0].content).toBe("ok");
  });
});
