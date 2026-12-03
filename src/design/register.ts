// src/design/register.ts — Tool MCP `claude_design` (Teacher Claude · ISyCo Design Playbook).
//
// Una sola tool con `action`. El contenido sale siempre del .md del playbook (playbookPath()), con su
// sha256, para que quien la use pueda citar exactamente qué versión aplicó.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readFileSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { homedir } from "node:os";
import { loadPlaybook, platformGuide, PLATFORMS, playbookPath, section, type Playbook } from "./playbook";
import { review } from "./review";
import { getJob, startTypecheck, waitJob } from "./typecheck";

export const ACTIONS = ["overview", "checklist", "rule", "section", "template", "rubric", "platform", "antipatterns", "review", "typecheck"] as const;

const MAX_REVIEW_BYTES = 2 * 1024 * 1024;

function text(body: string, isError = false) {
  return { content: [{ type: "text" as const, text: body }], ...(isError ? { isError: true } : {}) };
}

function header(pb: Playbook): string {
  return `<!-- Claude Design · ${pb.title} · ${pb.path} · sha256 ${pb.sha256.slice(0, 16)} -->`;
}

export interface DesignArgs {
  action: (typeof ACTIONS)[number];
  rule?: number;
  section?: string;
  platform?: (typeof PLATFORMS)[number];
  path?: string;
  content?: string;
  filename?: string;
  worktree?: string;
  job_id?: string;
  wait_ms?: number;
  max_findings?: number;
}

export async function runDesign(args: DesignArgs, pbPath = playbookPath()) {
  let pb: Playbook;
  try {
    pb = loadPlaybook(pbPath);
  } catch (e) {
    return text(`No pude leer el playbook en ${pbPath} (ISYMCP_DESIGN_PLAYBOOK): ${e instanceof Error ? e.message : e}`, true);
  }
  const sec = (key: string) => {
    const s = section(pb, key);
    return s ? text(`${header(pb)}\n${s.body}`) : text(`El playbook no tiene la sección ${key}.`, true);
  };
  switch (args.action) {
    case "overview": {
      const toc = pb.sections.map((s) => `- §${s.key} ${s.title}`).join("\n");
      return text(
        `${header(pb)}\n# ${pb.title}\n\n` +
          `Se invoca con «usa Teacher Claude / Claude Design para diseñar o editar esta interfaz».\n` +
          `Flujo: checklist → platform → template (rellenar ANTES de editar) → editar → review sobre el archivo → typecheck (iOS) → rubric con evidencia.\n\n` +
          `${section(pb, "0")?.body ?? ""}\n\n## Índice\n${toc}\n\n` +
          `Reglas: ${pb.checklist.length} (MUST ${pb.checklist.filter((c) => c.tier === "MUST").length}, ` +
          `SHOULD ${pb.checklist.filter((c) => c.tier === "SHOULD").length}, PREF ${pb.checklist.filter((c) => c.tier === "PREF").length}). ` +
          `Detalle de una: action=rule, rule=N.`,
      );
    }
    case "checklist":
      return sec("1");
    case "rule": {
      const r = args.rule !== undefined ? pb.rules.get(args.rule) : undefined;
      if (!r) return text(`Regla inexistente: ${args.rule}. Hay R1..R${Math.max(...pb.rules.keys())}.`, true);
      const item = pb.checklist.find((c) => c.n === r.n);
      return text(`${header(pb)}\n[${item?.tier ?? "?"}] ${item?.text ?? ""}\n\n${r.body}`);
    }
    case "section":
      return args.section ? sec(args.section) : text("Falta `section` (p. ej. \"3\", \"9b\" o parte del título).", true);
    case "template":
      return sec("4");
    case "rubric":
      return sec("8");
    case "antipatterns":
      return sec("7");
    case "platform": {
      if (!args.platform) return text(`Falta \`platform\`: ${PLATFORMS.join(" | ")}.`, true);
      const g = platformGuide(pb, args.platform);
      return g ? text(`${header(pb)}\n${g}`) : text(`El playbook no tiene guía para ${args.platform}.`, true);
    }
    case "review": {
      let body = args.content;
      let name = args.filename ?? "";
      if (body === undefined) {
        if (!args.path) return text("review necesita `path` o `content` (+ `filename` para saber el lenguaje).", true);
        const p = resolve(args.path.replace(/^~(?=\/|$)/, homedir()));
        try {
          if (statSync(p).size > MAX_REVIEW_BYTES) return text(`${p} supera ${MAX_REVIEW_BYTES} bytes.`, true);
          body = readFileSync(p, "utf8");
        } catch (e) {
          return text(`No pude leer ${p}: ${e instanceof Error ? e.message : e}`, true);
        }
        name = name || p;
      }
      const result = review(pb, body, name || "input.txt", args.max_findings ?? 60);
      return text(
        JSON.stringify(
          {
            ok: true,
            playbook: { path: pb.path, sha256: pb.sha256, version: pb.version },
            file: name ? basename(name) : null,
            method: "heurística estática: sospechosos para la rúbrica §8, no un veredicto",
            ...result,
          },
          null,
          2,
        ),
      );
    }
    case "typecheck": {
      let job = args.job_id ? getJob(args.job_id) : undefined;
      if (args.job_id && !job) return text(`job_id desconocido: ${args.job_id} (los trabajos viven en memoria del servidor).`, true);
      if (!job) {
        if (!args.worktree) return text("typecheck necesita `worktree` (raíz de un checkout de iSyCodeMovil) o `job_id`.", true);
        job = startTypecheck(args.worktree);
      }
      await waitJob(job, args.wait_ms ?? 45_000);
      if (!job.result) {
        const running = { ok: null, state: "running", job_id: job.id, worktree: job.worktree, elapsed_ms: Date.now() - job.started, next: `claude_design(action=typecheck, job_id=${job.id})` };
        return text(JSON.stringify(running, null, 2));
      }
      return text(JSON.stringify({ state: "done", job_id: job.id, ...job.result }, null, 2), job.result.error_count < 0);
    }
  }
}

export function registerDesignTools(server: McpServer): void {
  server.registerTool(
    "claude_design",
    {
      title: "Claude Design",
      description:
        "Claude Design (Teacher Claude · ISyCo Design Playbook): cómo diseña y edita interfaces Claude en los proyectos de Danny, " +
        "con reglas MUST/SHOULD/PREF sacadas de commits reales. Acciones: overview (empieza aquí), checklist, rule (rule=N), " +
        "section (section=\"3\"), template (plantilla para editar una pantalla existente sin rehacer la app), rubric (revisión §8), " +
        "antipatterns, platform (ios|web|desktop|android|tui), review (path o content+filename: hallazgos estáticos por regla en " +
        "Swift/HTML/CSS/JS) y typecheck (worktree de iSyCodeMovil: swiftc contra el SDK iPhoneOS de xtool; tarda ~1 min, devuelve job_id si no acaba en wait_ms). El texto sale del .md " +
        "en vivo, con su sha256 para citarlo.",
      inputSchema: {
        action: z.enum(ACTIONS).describe("Qué devolver o ejecutar"),
        rule: z.number().int().min(1).max(99).optional().describe("Número de regla para action=rule (ver checklist)"),
        section: z.string().optional().describe("Sección para action=section: número (\"3\", \"9b\") o parte del título"),
        platform: z.enum(PLATFORMS).optional().describe("Plataforma para action=platform"),
        path: z.string().optional().describe("Archivo a revisar (action=review). Acepta ~/..."),
        content: z.string().optional().describe("Código a revisar en lugar de path (action=review)"),
        filename: z.string().optional().describe("Nombre/extensión del código en content (p. ej. View.swift, app.css)"),
        worktree: z.string().optional().describe("Raíz de un checkout de iSyCodeMovil (action=typecheck)"),
        job_id: z.string().optional().describe("Consulta un typecheck ya lanzado (action=typecheck)"),
        wait_ms: z.number().int().min(0).max(50_000).optional().describe("Cuánto esperar el typecheck antes de devolver job_id (por defecto 45000)"),
        max_findings: z.number().int().min(1).max(500).optional().describe("Máximo de hallazgos en review (por defecto 60)"),
      },
    },
    async (args) => runDesign(args as DesignArgs),
  );
}
