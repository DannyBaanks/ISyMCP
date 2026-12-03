// src/disk/policy.ts — Clasificación y límites del MCP `isymcp-disk`.
//
// Regla base: `disk_report`/`disk_plan` son de SOLO LECTURA. `disk_apply` es la
// única tool con efectos y exige (a) un plan persistido, (b) `confirm: true`,
// (c) que cada ruta caiga dentro de una raíz permitida y (d) que su riesgo no
// sea `keep`. Todo lo demás se niega y se reporta; nunca se "adivina".
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve, sep } from "node:path";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

export type Kind = "cache" | "build" | "vcs" | "toolchain" | "logs" | "media" | "data" | "unknown";
export type Risk = "safe" | "regenerable" | "review" | "keep";

export interface Classification {
  kind: Kind;
  risk: Risk;
  reason: string;
  /** Comando que reconstruye el contenido; null si no aplica o no se conoce. */
  regenerate: string | null;
}

/** Raíces donde `disk_apply` puede borrar. `ISYMCP_DISK_ROOTS` (separador de PATH: `:` POSIX, `;` Windows) las reemplaza. */
export function allowedRoots(env: Record<string, string | undefined> = process.env): string[] {
  const configured = (env.ISYMCP_DISK_ROOTS ?? "").trim();
  if (configured) {
    return configured
      .split(delimiter)
      .map((value) => value.trim())
      .filter(Boolean)
      .map((value) => resolve(value));
  }
  return [resolve(homedir()), resolve("/tmp/opencode")];
}

/** true si `candidate` está dentro (o es) una de las raíces permitidas, tras resolver symlinks léxicamente. */
export function isAllowedPath(candidate: string, roots = allowedRoots()): boolean {
  const target = resolve(candidate);
  return roots.some((root) => target === root || target.startsWith(root.endsWith(sep) ? root : root + sep));
}

const LOCKFILES: Array<[string, string]> = [
  ["bun.lock", "bun install"],
  ["bun.lockb", "bun install"],
  ["pnpm-lock.yaml", "pnpm install"],
  ["yarn.lock", "yarn install"],
  ["package-lock.json", "npm ci"],
];

function packageInstallCommand(dir: string): string {
  const parent = dirname(dir);
  for (const [file, command] of LOCKFILES) {
    if (existsSync(join(parent, file))) return command;
  }
  return "npm install";
}

/** Clasifica una ruta por su nombre y el contexto inmediato (hermanos del padre). */
export function classify(path: string): Classification {
  const name = basename(path);
  const lower = name.toLowerCase();
  const parent = dirname(path);

  // Contenido interno de un VCS: nunca se propone, ni con perfil aggressive.
  const segments = resolve(path).split(sep).filter(Boolean);
  if (segments.some((segment) => segment === ".git" || segment === ".hg" || segment === ".svn")) {
    return { kind: "vcs", risk: "keep", reason: "contenido interno de un repositorio VCS: borrarlo lo corrompe", regenerate: null };
  }

  if (lower === ".git") {
    return { kind: "vcs", risk: "keep", reason: "historial git: borrarlo destruye commits no publicados", regenerate: null };
  }
  if (lower === "node_modules") {
    return { kind: "build", risk: "regenerable", reason: "dependencias instaladas", regenerate: packageInstallCommand(path) };
  }
  if (lower === "target" && (existsSync(join(parent, "Cargo.toml")) || existsSync(join(path, "CACHEDIR.TAG")))) {
    return { kind: "build", risk: "regenerable", reason: "artefactos de compilación Rust", regenerate: "cargo build" };
  }
  if (lower === ".zig-cache" || lower === "zig-cache" || lower === "zig-out") {
    return { kind: "build", risk: "regenerable", reason: "artefactos de compilación Zig", regenerate: "zig build" };
  }
  if (lower === ".venv" || lower === "venv" || lower === ".virtualenv") {
    return { kind: "build", risk: "regenerable", reason: "entorno virtual Python", regenerate: "python3 -m venv .venv && pip install -r requirements.txt" };
  }
  if (lower === "__pycache__" || lower === ".pytest_cache" || lower === ".mypy_cache" || lower === ".ruff_cache") {
    return { kind: "cache", risk: "safe", reason: "caché de Python", regenerate: null };
  }
  if ([".next", ".nuxt", ".svelte-kit", ".turbo", ".parcel-cache", ".vite", ".webpack", "coverage"].includes(lower)) {
    return { kind: "build", risk: "regenerable", reason: "caché/salida de build JS", regenerate: "npm run build" };
  }
  if (lower === "dist" || lower === "build" || lower === "out" || lower === "target" || lower === "obj" || lower === "bin") {
    return { kind: "build", risk: "regenerable", reason: "salida de build (verifica que no esté versionada)", regenerate: "recompilar el proyecto" };
  }
  if (lower === ".cache" || lower === "cache" || lower === "caches" || lower === "cache2" || lower === "codecache" || lower === "gpucache") {
    return { kind: "cache", risk: "safe", reason: "caché regenerable por la aplicación", regenerate: null };
  }
  if (lower === ".trash" || lower === "trash" || lower === "trash-1000") {
    return { kind: "cache", risk: "safe", reason: "papelera", regenerate: null };
  }
  if (
    [".cargo", ".rustup", ".elan", ".ghcup", ".nvm", ".pyenv", ".sdkman", ".gradle", ".m2", ".swiftpm", "toolchains", "registry"].includes(lower)
  ) {
    return { kind: "toolchain", risk: "keep", reason: "toolchain instalado: reinstalarlo es caro y algunos no son reproducibles", regenerate: null };
  }
  if (lower === "logs" || lower === "log" || lower.endsWith(".log")) {
    return { kind: "logs", risk: "review", reason: "logs: pueden ser evidencia; revisa antigüedad antes de borrar", regenerate: null };
  }
  if (lower === "steamapps" || lower === "workshop" || lower === "compatdata") {
    return { kind: "data", risk: "keep", reason: "datos de juegos/partidas: no es caché", regenerate: null };
  }
  if (lower === "models" || lower === "checkpoints" || lower === "huggingface" || lower === "hub") {
    return { kind: "data", risk: "review", reason: "modelos/pesos: re-descargables pero caros; decide con intención", regenerate: null };
  }
  return { kind: "unknown", risk: "review", reason: "sin regla conocida: inspecciona antes de borrar", regenerate: null };
}

/** Un plan solo propone borrar lo que tiene una vía de reconstrucción o es caché declarada. */
export function isProposable(path: string): boolean {
  const { risk } = classify(path);
  return risk === "safe" || risk === "regenerable" || risk === "review";
}

/** Raíz del repo git que contiene `path`, o null. Sigue `.git` como archivo (worktrees). */
export function findGitRoot(path: string): string | null {
  let current = resolve(path);
  for (let depth = 0; depth < 60; depth += 1) {
    if (existsSync(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

/**
 * Cuántos archivos versionados por git hay bajo `path`. `null` = no es repo o
 * git no está disponible. Un `dist/` con archivos versionados NO es caché.
 */
export function trackedCount(path: string): number | null {
  const target = resolve(path);
  const root = findGitRoot(target);
  if (!root) return null;
  const relative = target === root ? "." : target.slice(root.length + 1);
  const result = spawnSync("git", ["-C", root, "ls-files", "-z", "--", relative], {
    encoding: "utf8",
    timeout: 20_000,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  if (result.error || result.status !== 0 || typeof result.stdout !== "string") return null;
  return result.stdout.split("\0").filter(Boolean).length;
}

/** Nunca se borra una raíz permitida, HOME, "/" ni rutas demasiado superficiales. */
export function isDeletableTarget(path: string, roots = allowedRoots()): { ok: boolean; reason?: string } {
  const target = resolve(path);
  if (target === sep || target === "/") return { ok: false, reason: "raíz del sistema" };
  if (target === resolve(homedir())) return { ok: false, reason: "HOME completo" };
  if (roots.includes(target)) return { ok: false, reason: "raíz permitida completa" };
  if (!isAllowedPath(target, roots)) return { ok: false, reason: "fuera de las raíces permitidas" };
  const depth = target.split(sep).filter(Boolean).length;
  if (depth < 3) return { ok: false, reason: "ruta demasiado superficial" };
  const { risk } = classify(target);
  if (risk === "keep") return { ok: false, reason: `riesgo keep: ${classify(target).reason}` };
  return { ok: true };
}

/**
 * Herencia de raíz: si escaneas un directorio que YA es caché o build
 * (`~/.cache`, `node_modules`, `target`), sus hijos sin regla propia son parte
 * de ese mismo artefacto. Sin esto, `disk_plan ~/.cache --profile safe` no
 * propondría nada porque cada app inventa su propio nombre de subcarpeta.
 * Las reglas explícitas (models, .git, toolchains) siempre ganan.
 */
export function inheritFromRoot(root: string, entry: { kind: Kind; risk: Risk; reason: string; regenerate: string | null }): {
  kind: Kind;
  risk: Risk;
  reason: string;
  regenerate: string | null;
} {
  const rootClass = classify(root);
  if (rootClass.risk === "review" || rootClass.risk === "keep") return entry;
  if (entry.kind !== "unknown") return entry;
  return {
    kind: rootClass.kind,
    risk: rootClass.risk,
    reason: `contenido de ${rootClass.kind === "cache" ? "un directorio de caché" : "un directorio de build"}; se reconstruye desde su raíz`,
    regenerate: rootClass.regenerate,
  };
}
