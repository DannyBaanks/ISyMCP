import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { forgetConversationUrl } from "../src/cli/commands/chat";

// An explicit pool path: the module-level default is fixed at first import and
// may already point at the real ~/.codex-web-http pool in the full suite.
const home = mkdtempSync(join(tmpdir(), "isymcp-pool-"));
const pool = join(home, "run", "cli-chat-pool.json");

describe("CLI chat pool: forgetConversationUrl", () => {
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  test("drops a full conversation and clears it as current", () => {
    const a = "https://chatgpt.com/c/aaaaaaaa-1111-2222-3333-444444444444";
    const b = "https://chatgpt.com/c/bbbbbbbb-1111-2222-3333-444444444444";
    forgetConversationUrl(a, pool); // no pool file yet: nothing to do
    expect(existsSync(pool)).toBe(false);
    mkdirSync(join(home, "run"), { recursive: true });
    writeFileSync(pool, JSON.stringify({ conversations: [a, b], current: a }));
    forgetConversationUrl(a, pool);
    expect(JSON.parse(readFileSync(pool, "utf8"))).toEqual({ conversations: [b] });
    forgetConversationUrl("https://chatgpt.com/c/not-in-pool-0000", pool);
    expect(JSON.parse(readFileSync(pool, "utf8"))).toEqual({ conversations: [b] });
  });
});
