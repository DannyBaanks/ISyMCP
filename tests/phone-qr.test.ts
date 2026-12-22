// tests/phone-qr.test.ts — el enlace y el QR para emparejar el celular.
import { describe, expect, it } from "bun:test";
import { phonePairingLink, qrMatrix, terminalQr } from "../src/phone/qr";

describe("QR para emparejar", () => {
  it("PQ-01: el enlace lleva servidor y código, codificados", () => {
    const link = phonePairingLink("http://100.101.102.103:8797", "ABCD-EFGH");
    expect(link).toBe("iyscodemovil://isymcp?server=http%3A%2F%2F100.101.102.103%3A8797&code=ABCD-EFGH");
    const u = new URL(link);
    expect(u.searchParams.get("server")).toBe("http://100.101.102.103:8797");
    expect(u.searchParams.get("code")).toBe("ABCD-EFGH");
  });

  it("PQ-02: la matriz es cuadrada, con los tres patrones de esquina", () => {
    const m = qrMatrix(phonePairingLink("http://100.64.0.1:8797", "ZZZZ-9999"));
    const n = m.length;
    expect(n).toBeGreaterThanOrEqual(21);
    expect(m.every((row) => row.length === n)).toBe(true);
    for (const [r, c] of [[0, 0], [0, n - 7], [n - 7, 0]]) {
      expect(m[r]![c]).toBe(true);
      expect(m[r + 3]![c + 3]).toBe(true);
      expect(m[r + 1]![c + 1]).toBe(false);
    }
  });

  it("PQ-03: en la terminal, dos filas por renglón y fondo blanco", () => {
    const text = "iyscodemovil://isymcp?server=x&code=y";
    const n = qrMatrix(text).length;
    const lines = terminalQr(text, 2).split("\n");
    expect(lines.length).toBe(Math.ceil((n + 4) / 2));
    expect(lines[0]!.startsWith("\x1b[47m\x1b[30m")).toBe(true);
  });
});
