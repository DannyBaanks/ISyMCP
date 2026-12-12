// ChatGPT stops taking turns in a conversation at its maximum length and shows
// a notice instead of answering (seen 2026-12-11). The bridge must name that
// failure, and the CLI pool must drop the thread instead of rotating into it.
import { describe, expect, test } from "bun:test";
import { CONVERSATION_FULL_RE } from "../src/web-turn";
import { errorKind } from "../src/chat-turn";

describe("conversation at maximum length", () => {
  test("detects the Spanish and English notices", () => {
    expect(CONVERSATION_FULL_RE.test(
      "Has alcanzado la longitud máxima para esta conversación, pero puedes continuar hablando si empiezas un nuevo chat.")).toBe(true);
    expect(CONVERSATION_FULL_RE.test(
      "You've reached the maximum length for this conversation, but you can keep talking by starting a new chat.")).toBe(true);
  });

  test("ordinary replies are not mistaken for the notice", () => {
    expect(CONVERSATION_FULL_RE.test("La longitud del archivo es máxima en esta prueba.")).toBe(false);
    expect(CONVERSATION_FULL_RE.test("Here is the maximum value for this column.")).toBe(false);
  });

  test("maps to its own chat error kind", () => {
    expect(errorKind("web_conversation_full: llena")).toBe("conversation_full");
    expect(errorKind("web_capture_empty: x")).toBe("capture");
  });
});
