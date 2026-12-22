// src/phone/qr.ts — enlace y código QR para emparejar la app del celular sin teclear IP ni código.
import qrcode from "../vendor/qrcode-generator.mjs";

/** Enlace que abre la app y llena servidor y código (la app pide Face ID antes de emparejar). */
export function phonePairingLink(serverUrl: string, code: string): string {
  const q = new URLSearchParams({ server: serverUrl, code });
  return `iyscodemovil://isymcp?${q.toString()}`;
}

/** Matriz del QR: true = módulo oscuro. */
export function qrMatrix(text: string): boolean[][] {
  const q = qrcode(0, "M");
  q.addData(text, "Byte");
  q.make();
  const n = q.getModuleCount();
  return Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => q.isDark(r, c)));
}

/**
 * El QR para la terminal: fondo blanco explícito (sirve en temas claros y oscuros) y dos filas de
 * módulos por renglón con medios bloques, para que quepa en una ventana normal.
 */
export function terminalQr(text: string, quiet = 2): string {
  const m = qrMatrix(text);
  const n = m.length;
  const dark = (r: number, c: number) => r >= 0 && c >= 0 && r < n && c < n && m[r]![c]!;
  const lines: string[] = [];
  for (let r = -quiet; r < n + quiet; r += 2) {
    let line = "\x1b[47m\x1b[30m";
    for (let c = -quiet; c < n + quiet; c++) {
      const top = dark(r, c);
      const bottom = dark(r + 1, c);
      line += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " ";
    }
    lines.push(`${line}\x1b[0m`);
  }
  return lines.join("\n");
}
