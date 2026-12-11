import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const home = mkdtempSync(join(tmpdir(), "isymcp-pool-"));
const prev = process.env.CODEX_WEB_HTTP_HOME;

describe("CLI chat pool: forgetConversationUrl", () => {
  beforeAll(() => { process.env.CODEX_WEB_HTTP_HOME = home; });
  afterAll(() => {
    if (prev === undefined) delete process.env.CODEX_WEB_HTTP_HOME; else process.env.CODEX_WEB_HTTP_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  });

  test("drops a full conversation and clears it as current", async () => {
    const { forgetConversationUrl, CLI_CHAT_POOL } = await import("../src/cli/commands/chat");
    expect(CLI_CHAT_POOL.startsWith(home)).toBe(true);
    const a = "https://chatgpt.com/c/aaaaaaaa-1111-2222-3333-444444444444";
    const b = "https://chatgpt.com/c/bbbbbbbb-1111-2222-3333-444444444444";
    mkdirSync(join(CLI_CHAT_POOL, ".."), { recursive: true });
    writeFileSync(CLI_CHAT_POOL, JSON.stringify({ conversations: [a, b], current: a }));
    forgetConversationUrl(a);
    expect(JSON.parse(readFileSync(CLI_CHAT_POOL, "utf8"))).toEqual({ conversations: [b] });
    forgetConversationUrl("https://chatgpt.com/c/not-in-pool-0000");
    expect(JSON.parse(readFileSync(CLI_CHAT_POOL, "utf8"))).toEqual({ conversations: [b] });
  });
});
