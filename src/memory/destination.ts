// src/memory/destination.ts — Contrato de destino de memory_add: visibilidad ≠ persistencia.
//
// VISIBILIDAD = quién puede descubrir la nota. Solo el banco compartido lo ve otro agente;
//               agent:<id> y personal:<id> son privados por diseño.
// PERSISTENCIA = si sobrevive a la sesión. Una nota compartida en una ruta temporal es efímera;
//               una nota privada en $HOME es persistente. Son ejes independientes.
//
// Todo se calcula con rutas canónicas (realpath), nunca con subcadenas del nombre.
// Módulo puro: no importa el servicio (las rutas de banco llegan ya resueltas) para evitar ciclos.
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { MemorySpace } from "./policy";

export type Visibility = "shared" | "agent_private" | "personal_private";
export type Persistence = "persistent" | "ephemeral";

export interface DestinationReceipt {
  space: MemorySpace;
  /** Etiqueta lógica, sin rutas absolutas (no se divulga metadata privada a otros agentes). */
  logical_bank: string;
  visibility: Visibility;
  persistence: Persistence;
  discoverable_by_others: boolean;
}

export interface DestinationWarning {
  code: "DESTINATION_IMPLICIT" | "DESTINATION_EPHEMERAL";
  message: string;
  /** Pregunta que el agente debe trasladar a Danny antes de publicar. */
  ask?: string;
}

/**
 * realpath del ancestro existente más largo + el resto sin resolver. Así un banco que aún no existe
 * dentro de un symlink (agents-link/chatgpt/bank) sigue el symlink y se clasifica por su destino real.
 */
export function canonicalPath(p: string): string {
  const abs = resolve(p);
  let current = abs;
  const rest: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return rest.length ? join(real, ...rest.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return abs;
      rest.push(basename(current));
      current = parent;
    }
  }
}

/** true si `p` es `base` o está dentro de él, comparando por componentes (no por subcadena). */
export function isWithin(p: string, base: string): boolean {
  const rel = relative(base, p);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(".." + sep);
}

export function ephemeralRoots(env: Record<string, string | undefined>): string[] {
  const raw = [tmpdir(), "/tmp", "/var/tmp", "/dev/shm", env.XDG_RUNTIME_DIR ?? "", ...(env.ISYMEM_EPHEMERAL_DIRS ?? "").split(delimiter)];
  return [...new Set(raw.map((r) => r.trim()).filter(Boolean).map(canonicalPath))];
}

export function isEphemeralPath(bankDir: string, env: Record<string, string | undefined>): boolean {
  const real = canonicalPath(bankDir);
  return ephemeralRoots(env).some((root) => isWithin(real, root));
}

/**
 * Recibo determinista del destino de una escritura.
 * - shared: el banco efectivo (canónico) es el banco compartido, aunque se pidiera por otra ruta (symlink).
 * - agent_private / personal_private: privados aunque sean persistentes.
 */
export function classifyDestination(args: {
  space: MemorySpace;
  logicalBank: string;
  bankDir: string;
  /** null cuando el banco compartido no está configurado: nunca se compara contra el cwd. */
  sharedDir: string | null;
  env: Record<string, string | undefined>;
}): DestinationReceipt {
  const realBank = canonicalPath(args.bankDir);
  const realShared = args.sharedDir ? canonicalPath(args.sharedDir) : null;
  let visibility: Visibility;
  if (args.space === "shared" || (realShared !== null && realBank === realShared)) visibility = "shared";
  else if (args.space === "personal") visibility = "personal_private";
  else visibility = "agent_private";
  return {
    space: args.space,
    logical_bank: args.logicalBank,
    visibility,
    persistence: isEphemeralPath(args.bankDir, args.env) ? "ephemeral" : "persistent",
    discoverable_by_others: visibility === "shared",
  };
}

/**
 * Avisos estructurados para una escritura. Solo el destino IMPLÍCITO de una nota de proyecto
 * (sin `space` explícito) avisa de no-descubribilidad: un destino elegido por el agente es su decisión.
 * Nunca promociona ni cambia el espacio; solo avisa.
 */
export function destinationWarnings(args: {
  receipt: DestinationReceipt;
  implicitSpace: boolean;
  projectNote: boolean;
}): DestinationWarning[] {
  const out: DestinationWarning[] = [];
  const { receipt } = args;
  if (args.implicitSpace && args.projectNote && !receipt.discoverable_by_others) {
    out.push({
      code: "DESTINATION_IMPLICIT",
      message:
        `Esta nota queda en ${receipt.logical_bank} (${receipt.visibility}); otros agentes no podrán descubrirla. ` +
        "No se pidió un destino explícito: el espacio por defecto es privado.",
      ask: `¿Guardar en shared o mantener privada en ${receipt.logical_bank}?`,
    });
  }
  if (receipt.persistence === "ephemeral") {
    out.push({
      code: "DESTINATION_EPHEMERAL",
      message: `El banco ${receipt.logical_bank} está en una ruta temporal; puede desaparecer al reiniciar.`,
    });
  }
  return out;
}

/** Mismatch del contrato `destination`: devuelve el motivo o null si la escritura puede seguir. */
export function destinationMismatch(expected: "shared" | "private" | undefined, space: MemorySpace): string | null {
  if (expected === "shared" && space !== "shared") {
    return `DESTINATION_MISMATCH expected=shared actual=${space}. Nada se escribió. Pasa space='shared' para publicar.`;
  }
  if (expected === "private" && space === "shared") {
    return "DESTINATION_MISMATCH expected=private actual=shared. Nada se escribió.";
  }
  return null;
}

/** Extrae `indexed=` de la línea DESTINATION que imprime el CLI (ausente en CLIs anteriores → null). */
export function parseIndexed(output: string): string | null {
  const m = /DESTINATION: .*?indexed=(\S+)/.exec(output);
  return m ? m[1] : null;
}
