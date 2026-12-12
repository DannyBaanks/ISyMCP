import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { callGitHubApi, type GitHubApiResponse } from "../github/client";
import { resolveActiveGitHubToken } from "../github/tokens";
import { CONTROL_CENTER_URI } from "./video";

export const GITHUB_EXPLORE_TOOL = "isymcp_github_explore";

const connection = z.string().regex(/^[a-f0-9]{64}$/);
const repository = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/);
const page = z.number().int().min(1).max(1000).default(1);
const inputSchema = z.discriminatedUnion("view", [
  z.object({ view: z.literal("connect") }).strict(),
  z.object({ view: z.literal("repositories"), connection, page }).strict(),
  z.object({ view: z.literal("pulls"), connection, repository, page,
    state: z.enum(["open", "closed", "all"]).default("open") }).strict(),
  z.object({ view: z.literal("pull"), connection, repository, number: z.number().int().positive() }).strict(),
]);
const toolInput = z.object({ request: inputSchema }).strict();

const REPO_PAGE = 24;
const PULL_PAGE = 16;
const DETAIL_PAGE = 30;

type GitHubRepository = { full_name: string; description: string | null; private: boolean; updated_at: string };
type GitHubPull = {
  number: number; title: string; state: string; draft?: boolean; merged?: boolean; merged_at?: string | null;
  user: { login: string } | null; updated_at: string; changed_files?: number; mergeable?: boolean | null;
  mergeable_state?: string;
  head: { sha: string; ref: string }; base: { ref: string };
};
type Review = { user: { login: string } | null; state: string; submitted_at: string | null };
type ChangedFile = { filename: string; status: string; additions: number; deletions: number };
type CheckRun = { name: string; status: string; conclusion: string | null };
type CommitStatus = { context: string; state: string };

function errorMessage(result: GitHubApiResponse, subject: string): string {
  if (result.status === 401) return "GitHub rechazó la conexión. Renueva la credencial en ISyMCP y vuelve a conectar.";
  if (result.status === 429 || (result.status === 403 && result.rateLimitRemaining === 0)) {
    return "Se alcanzó el límite de consultas de GitHub. Inténtalo más tarde.";
  }
  if (result.status === 404) return `GitHub no encontró ${subject} o esta cuenta no puede verlo.`;
  if (result.status === 403) return `GitHub no permite consultar ${subject} con esta conexión.`;
  return `No se pudo consultar ${subject} en GitHub. Inténtalo de nuevo.`;
}

function failure(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

function payload(summary: string, data: Record<string, unknown>): CallToolResult {
  // Keep repository data in the app result, outside the text shown to the model.
  return { content: [{ type: "text", text: summary }], _meta: { github: data } };
}

const short = (text: string | null | undefined, limit = 240) => (text ?? "").slice(0, limit);

function pullSummary(pull: GitHubPull) {
  return {
    number: pull.number, title: short(pull.title), author: short(pull.user?.login, 80),
    state: pull.merged || pull.merged_at ? "merged" : pull.draft && pull.state === "open" ? "draft" : pull.state,
    updated_at: pull.updated_at,
  };
}

function section<T, S>(result: GitHubApiResponse<T[]>, subject: string, project: (item: T) => S) {
  const items = result.ok && Array.isArray(result.data) ? result.data : null;
  return {
    items: items?.map(project) ?? [],
    error: items ? null : errorMessage(result, subject),
    has_more: result.hasNextPage === true,
  };
}

export function createGitHubExplorer(
  query = callGitHubApi,
  resolve = () => resolveActiveGitHubToken({ fallbackOnExpired: false, fallbackToCli: false }),
) {
  const key = randomBytes(32);
  const connectionFor = (token: string) => createHmac("sha256", key).update(token).digest("hex");

  return async (input: z.infer<typeof inputSchema>): Promise<CallToolResult> => {
    try {
      const credential = await resolve();
      const token = credential.token;
      if (!token || credential.is_expired) {
        return failure(credential.is_expired
          ? "La credencial de GitHub venció. Renuévala en ISyMCP y vuelve a conectar."
          : "Configura una credencial de GitHub para este perfil de ISyMCP y vuelve a conectar.");
      }
      const handle = connectionFor(token);
      if (input.view !== "connect" &&
          !timingSafeEqual(Buffer.from(input.connection, "hex"), Buffer.from(handle, "hex"))) {
        return failure("La conexión de GitHub cambió. Vuelve a conectar para ver la cuenta actual.");
      }
      const get = <T>(path: string, params?: Record<string, string | number>) =>
        query<T>(path, { customToken: token, params });

      if (input.view === "connect") {
        const user = await get<{ login: string }>("/user");
        if (!user.ok) return failure(errorMessage(user, "la cuenta"));
        if (!user.data?.login) return failure("GitHub no devolvió la identidad de esta conexión.");
        return payload("Cuenta de GitHub verificada", { login: user.data.login, connection: handle });
      }

      if (input.view === "repositories") {
        const repos = await get<GitHubRepository[]>("/user/repos", {
          affiliation: "owner,collaborator,organization_member", sort: "pushed", per_page: REPO_PAGE, page: input.page,
        });
        if (!repos.ok || !Array.isArray(repos.data)) return failure(errorMessage(repos, "los repositorios"));
        return payload("Repositorios disponibles", {
          repositories: repos.data.filter((repo) => repository.safeParse(repo.full_name).success).map((repo) => ({
            name: repo.full_name, description: short(repo.description), private: repo.private,
          })),
          next_page: repos.hasNextPage && input.page < 1000 ? input.page + 1 : null,
        });
      }

      const repoPath = `/repos/${input.repository}`;
      if (input.view === "pulls") {
        const pulls = await get<GitHubPull[]>(`${repoPath}/pulls`, {
          state: input.state, per_page: PULL_PAGE, page: input.page,
        });
        if (!pulls.ok || !Array.isArray(pulls.data)) return failure(errorMessage(pulls, "los cambios de este repositorio"));
        return payload("Cambios propuestos", {
          pulls: pulls.data.map(pullSummary),
          next_page: pulls.hasNextPage && input.page < 1000 ? input.page + 1 : null,
        });
      }

      const pullPath = `${repoPath}/pulls/${input.number}`;
      const pr = await get<GitHubPull>(pullPath);
      if (!pr.ok || !pr.data) return failure(errorMessage(pr, "este cambio propuesto"));
      const head = pr.data.head?.sha;
      if (!head || !/^[a-f0-9]{40}$/i.test(head)) return failure("GitHub no devolvió la revisión de este cambio.");

      const [reviews, files, checks, statuses] = await Promise.all([
        get<Review[]>(`${pullPath}/reviews`, { per_page: DETAIL_PAGE }),
        get<ChangedFile[]>(`${pullPath}/files`, { per_page: DETAIL_PAGE }),
        get<{ check_runs: CheckRun[] }>(`${repoPath}/commits/${head}/check-runs`, { per_page: DETAIL_PAGE, filter: "latest" }),
        get<{ statuses: CommitStatus[] }>(`${repoPath}/commits/${head}/status`, { per_page: DETAIL_PAGE }),
      ]);
      const checkRuns = section({ ...checks, data: checks.data?.check_runs }, "las comprobaciones", ({ name, status, conclusion }) =>
        ({ name: short(name), status, conclusion }));
      const commitStatuses = section({ ...statuses, data: statuses.data?.statuses }, "los estados de la revisión", ({ context, state }) =>
        ({ name: short(context), status: state, conclusion: null }));
      return payload("Detalle del cambio propuesto", {
        pull: {
          ...pullSummary(pr.data), from: short(pr.data.head.ref), to: short(pr.data.base?.ref),
          changed_files: pr.data.changed_files, mergeable: pr.data.mergeable ?? null, mergeable_state: pr.data.mergeable_state,
        },
        reviews: section(reviews, "las revisiones", (review) => ({
          author: short(review.user?.login, 80), state: review.state, submitted_at: review.submitted_at,
        })),
        files: section(files, "los archivos modificados", (file) => ({
          name: short(file.filename, 500), status: file.status, additions: file.additions, deletions: file.deletions,
        })),
        checks: {
          items: [...checkRuns.items, ...commitStatuses.items],
          errors: [checkRuns.error, commitStatuses.error].filter(Boolean),
          has_more: checkRuns.has_more || commitStatuses.has_more,
        },
      });
    } catch {
      return failure("No se pudo consultar GitHub. Inténtalo de nuevo.");
    }
  };
}

const explore = createGitHubExplorer();

export function registerGitHubCardTool(server: McpServer, handler = explore): void {
  server.registerTool(GITHUB_EXPLORE_TOOL, {
    description: "Consulta la cuenta autenticada, repositorios y cambios propuestos para el panel de GitHub.",
    inputSchema: toolInput,
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: CONTROL_CENTER_URI, visibility: ["app"] }, "openai/widgetAccessible": true },
  }, ({ request }) => handler(request));
}

export async function handleGitHubCardApi(req: Request): Promise<Response> {
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const parsed = toolInput.safeParse(await req.json().catch(() => null));
  const headers = { "cache-control": "no-store" };
  if (!parsed.success) return Response.json(failure("Revisa el repositorio elegido o vuelve a conectar la cuenta."), { status: 400, headers });
  return Response.json(await explore(parsed.data.request), { headers });
}
