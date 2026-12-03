// Fake TUI desechable con la forma de pantalla de Claude Code (reglas ──── + editor `❯ `).
// Acepta bracketed paste (ESC[200~ … ESC[201~) como UN mensaje; Enter (CR) fuera de un pegado
// envía: el mensaje se añade a FAKE_LOG (JSONL) y el editor se vacía. FAKE_MODE=dialog muestra
// un diálogo de permisos en lugar del editor; FAKE_MODE=shell muestra el modo `!`.
import { appendFileSync } from "node:fs";

const LOG = process.env.FAKE_LOG ?? "/dev/null";
let mode = process.env.FAKE_MODE ?? "normal";
const RULE = "─".repeat(60);
const transcript: string[] = [`fake ${process.env.FAKE_NAME ?? "tui"} pid=${process.pid}`];
let editor = "";
let inPaste = false;
let pending = "";
let keystrokes = 0;

function render() {
  const out: string[] = [...transcript.slice(-20), ""];
  if (mode === "dialog") {
    out.push(RULE, " Bash command", "   rm -rf build", "", " Do you want to proceed?", " ❯ 1. Yes", "   2. No");
  } else {
    const lines = editor.split("\n");
    // Editor vacío: placeholder ATENUADO, como Claude Code (`Try "..."`).
    const first = editor ? lines[0] : "\x1b[2mTry \"fix lint errors\"\x1b[0m";
    out.push(RULE, `${mode === "shell" ? "!" : "❯"}\u00a0${first}`, ...lines.slice(1).map((l) => `  ${l}`), RULE, "  ⏵⏵ fake footer");
  }
  process.stdout.write("\x1b[2J\x1b[H" + out.join("\r\n"));
}

function submit() {
  if (!editor) return;
  appendFileSync(LOG, JSON.stringify({ text: editor, keystrokes }) + "\n");
  transcript.push(`> ${editor.split("\n")[0]}`, "● recibido");
  editor = "";
}

function feed(chunk: string) {
  pending += chunk;
  while (pending.length) {
    if (pending.startsWith("\x1b[200~")) { inPaste = true; pending = pending.slice(6); continue; }
    if (pending.startsWith("\x1b[201~")) { inPaste = false; pending = pending.slice(6); continue; }
    if (pending.startsWith("\x1b") && pending.length < 6) return; // secuencia incompleta
    const ch = pending[0];
    pending = pending.slice(1);
    keystrokes++;
    if (inPaste) { editor += ch === "\r" ? "\n" : ch; continue; }
    if (ch === "\r") submit();
    else if (ch === "\x7f") editor = editor.slice(0, -1);
    else if (ch === "\x1b") continue;
    else editor += ch;
  }
}

process.stdin.setRawMode?.(true);
process.stdout.write("\x1b[?2004h"); // pide bracketed paste, como Claude Code
process.stdin.on("data", (d) => { feed(d.toString("utf8")); render(); });
process.on("SIGUSR1", () => { mode = mode === "dialog" ? "normal" : "dialog"; render(); });
render();
setTimeout(() => process.exit(0), Number(process.env.FAKE_TTL_MS ?? 60_000)).unref?.();
setInterval(() => {}, 1 << 30);
