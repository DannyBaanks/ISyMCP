// src/cli/commands/compose.ts — `isymcp compose [list|approve <id>|complete <id>|cancel <id>]`
// Control local del operador sobre el catálogo y aprobación de ISyMCP Compose Dispatch.
import type { CliModule } from "../module";
import { flag } from "../args";
import { composeApprove, composeComplete, composeList, composeReconcile, type ComposeDispatchRecord } from "../../compose/service";

const USAGE = [
  "uso: isymcp compose [list [--project <p>] [--state <s>] [--json]]",
  "     isymcp compose approve <dispatch_id> [--mode auto|plan|accept-edits] [--terminal auto|gui|tmux]",
  "     isymcp compose complete <dispatch_id> --summary \"<texto>\" [--commits sha1,sha2] [--failed]",
  "     isymcp compose cancel <dispatch_id> [--reason \"<texto>\"]",
  "     isymcp compose reconcile <dispatch_id> [--apply] [--json]   (compara con la tarea del monitor; sin --apply solo informa)",
].join("\n");

export const composeModule: CliModule = {
  names: ["compose"],
  async run(sub, rest) {
    if (sub === "--help" || sub === "-h" || sub === "help") {
      console.log(USAGE);
      return;
    }

    if (!sub || sub === "list" || sub === "status") {
      const project = flag("--project", rest) ?? undefined;
      const agent = flag("--agent", rest) ?? undefined;
      const state = (flag("--state", rest) ?? undefined) as any;
      const res = composeList({ project, agent, state });
      if (rest.includes("--json")) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      const dispatches = (res.dispatches as ComposeDispatchRecord[]) ?? [];
      console.log(`ISyMCP Compose Catalog (${res.specs_count} specs · ${res.dispatches_count} dispatches)`);
      if (dispatches.length === 0) {
        console.log("  (sin despachos registrados aún)");
        return;
      }
      for (const d of dispatches) {
        console.log(
          `  ${d.dispatch_id.padEnd(20)} ${d.state.padEnd(17)} ${d.agent.padEnd(10)} ${d.compose_slug}@r${d.revision} (${d.workspace})` +
            (d.launched_mode ? ` mode=${d.launched_mode}` : "") +
            (d.observed && d.state !== "COMPLETED" ? ` [${d.observed.lifecycle}: ${d.observed.reason}]` : ""),
        );
      }
      return;
    }

    if (sub === "approve") {
      const id = rest[0]?.trim();
      if (!id) throw new Error(`dispatch_id requerido.\n${USAGE}`);
      const mode = (flag("--mode", rest) ?? "auto") as "plan" | "auto" | "accept-edits";
      const terminal = (flag("--terminal", rest) ?? "auto") as "auto" | "gui" | "tmux";
      const res = await composeApprove({ dispatch_id: id, approved_by: "operator-cli", mode, terminal });
      if (rest.includes("--json")) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.ok) {
        console.log(`  ✓ Compose dispatch ${id} APROBADO y lanzado (state=${res.state})`);
      } else {
        throw new Error(String(res.error ?? "Error aprobando compose dispatch"));
      }
      return;
    }

    if (sub === "complete") {
      const id = rest[0]?.trim();
      const summary = flag("--summary", rest)?.trim() ?? "";
      if (!id || !summary) throw new Error(`dispatch_id y --summary son requeridos.\n${USAGE}`);
      const commitsRaw = flag("--commits", rest) ?? "";
      const commits = commitsRaw ? commitsRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
      const status = rest.includes("--failed") ? "FAILED" : "COMPLETED";
      const res = composeComplete({ dispatch_id: id, status, result_summary: summary, commits, source: "operator-cli" });
      if (rest.includes("--json")) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.ok) {
        console.log(`  ✓ Dispatch ${id} marcado como ${status}`);
      } else {
        throw new Error(String(res.error ?? "Error completando dispatch"));
      }
      return;
    }

    if (sub === "cancel") {
      const id = rest[0]?.trim();
      if (!id) throw new Error(`dispatch_id requerido.\n${USAGE}`);
      const reason = flag("--reason", rest)?.trim() ?? "cancelled_by_operator";
      const res = composeComplete({ dispatch_id: id, status: "CANCELLED", result_summary: reason, source: "operator-cli" });
      if (rest.includes("--json")) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.ok) {
        console.log(`  ✓ Dispatch ${id} cancelado`);
      } else {
        throw new Error(String(res.error ?? "Error cancelando dispatch"));
      }
      return;
    }

    if (sub === "reconcile") {
      const id = rest[0]?.trim();
      if (!id || id.startsWith("--")) throw new Error(`dispatch_id requerido.\n${USAGE}`);
      const res = composeReconcile({ dispatch_id: id, apply: rest.includes("--apply") });
      if (rest.includes("--json")) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.ok === false) {
        throw new Error(String(res.error ?? "Error reconciliando dispatch"));
      } else {
        const o = (res.observed ?? (res.dispatch as ComposeDispatchRecord | undefined)?.observed) as { lifecycle?: string; reason?: string } | undefined;
        console.log(`  ${id}: action=${res.action}${res.proposed_state ? ` propuesto=${res.proposed_state}` : ""}${o ? ` ${o.lifecycle} (${o.reason})` : ""}${res.applied ? " [aplicado]" : " [solo lectura]"}`);
      }
      return;
    }

    throw new Error(`subcomando desconocido '${sub}'.\n${USAGE}`);
  },
};
