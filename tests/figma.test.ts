import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FigmaClient, type FigmaFileResponse, type FigmaNode } from "../src/figma/client";
import { buildFileOutline, compactTree, extractTokens, formatTokens, searchNodes } from "../src/figma/extract";
import { FigmaJobManager } from "../src/figma/jobs";
import { normalizeNodeId, parseFigmaTarget } from "../src/figma/url";

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), "isymcp-figma-test-"));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

const sampleTree: FigmaNode = {
  id: "0:0",
  name: "Document",
  type: "DOCUMENT",
  children: [
    {
      id: "0:1",
      name: "Dashboard",
      type: "CANVAS",
      children: [
        {
          id: "1:2",
          name: "HeroCard",
          type: "FRAME",
          layoutMode: "VERTICAL",
          itemSpacing: 16,
          paddingTop: 24,
          paddingRight: 24,
          paddingBottom: 24,
          paddingLeft: 24,
          cornerRadius: 12,
          absoluteBoundingBox: { x: 0, y: 0, width: 400, height: 220 },
          fills: [{ type: "SOLID", color: { r: 0.06, g: 0.09, b: 0.16, a: 1 } }],
          effects: [{ type: "DROP_SHADOW", radius: 12, offset: { x: 0, y: 4 }, color: { r: 0, g: 0, b: 0, a: 0.25 } }],
          children: [
            {
              id: "1:3",
              name: "Title",
              type: "TEXT",
              characters: "ISyCo Figma Async",
              style: { fontFamily: "Inter", fontWeight: 700, fontSize: 24, lineHeightPx: 32 },
              fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1, a: 1 } }],
            },
            {
              id: "1:4",
              name: "HiddenHelper",
              type: "RECTANGLE",
              visible: false,
            },
          ],
        },
      ],
    },
  ],
};

const sampleFile: FigmaFileResponse = {
  name: "ISyCo UI Kit",
  lastModified: "2026-12-03T12:00:00Z",
  version: "42",
  document: sampleTree,
  components: { "1:2": { key: "comp1", name: "HeroCard" } },
  styles: { "s:1": { key: "st1", name: "Surface/Dark", styleType: "FILL" } },
};

describe("figma url parser", () => {
  test("parses design URL with node-id normalization", () => {
    const r = parseFigmaTarget("https://www.figma.com/design/AbCdEf123456/My-App?node-id=12-34&t=xyz");
    expect(r.file_key).toBe("AbCdEf123456");
    expect(r.node_id).toBe("12:34");
    expect(r.kind).toBe("design");
    expect(r.title).toBe("My-App");
  });

  test("prefers branch key when present", () => {
    const r = parseFigmaTarget("https://www.figma.com/file/MainKey1234/branch/BranchKey99/Demo?node-id=1%3A9");
    expect(r.file_key).toBe("BranchKey99");
    expect(r.branch_key).toBe("BranchKey99");
    expect(r.node_id).toBe("1:9");
  });

  test("rejects non-figma URLs", () => {
    expect(() => parseFigmaTarget("https://example.com/design/AbCdEf123456")).toThrow();
    expect(normalizeNodeId("45-67")).toBe("45:67");
  });
});

describe("figma local extraction", () => {
  test("compactTree prunes hidden layers and keeps layout/typography", () => {
    const { tree, nodes_emitted, truncated } = compactTree(sampleTree.children![0].children![0]);
    expect(truncated).toBe(false);
    expect(nodes_emitted).toBe(2); // HeroCard + Title (HiddenHelper pruned)
    expect(tree?.layout).toMatchObject({ mode: "VERTICAL", gap: 16, padding: [24, 24, 24, 24] });
    expect(tree?.radius).toBe(12);
    expect(tree?.children?.[0]?.text).toBe("ISyCo Figma Async");
  });

  test("buildFileOutline + searchNodes work locally", () => {
    const outline = buildFileOutline(sampleFile);
    expect(outline.page_count).toBe(1);
    expect(outline.component_count).toBe(1);
    expect(outline.pages[0].frames[0].name).toBe("HeroCard");

    const hits = searchNodes(sampleTree, { query: "async", text_only: true });
    expect(hits.length).toBe(1);
    expect(hits[0].id).toBe("1:3");
  });

  test("extractTokens formats CSS, Tailwind, and SwiftUI", () => {
    const tokens = extractTokens(sampleTree);
    expect(tokens.colors.length).toBe(2);
    expect(tokens.typography[0].fontFamily).toBe("Inter");
    expect(tokens.radii).toContain(12);
    expect(tokens.spacings).toEqual([16, 24]);

    expect(formatTokens(tokens, "css")).toContain("--figma-color-1:");
    expect(formatTokens(tokens, "tailwind")).toContain("borderRadius");
    expect(formatTokens(tokens, "swiftui")).toContain("enum FigmaTokens");
  });
});

describe("figma client cache & async jobs", () => {
  test("caches GET /files and exports batch assets with SHA-256 manifest", async () => {
    const tmp = makeTmpDir();
    const prevKey = process.env.FIGMA_API_KEY;
    process.env.FIGMA_API_KEY = "figd_test_token";

    let fileCalls = 0;
    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/v1/files/TestKey12345")) {
        fileCalls += 1;
        return new Response(JSON.stringify(sampleFile), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/v1/images/TestKey12345")) {
        return new Response(
          JSON.stringify({ err: null, images: { "1:2": "https://cdn.example/1_2.png", "1:3": "https://cdn.example/1_3.png" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.startsWith("https://cdn.example/")) {
        return new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    try {
      const client = new FigmaClient({ fetchImpl: mockFetch, cacheDir: join(tmp, "cache") });
      const r1 = await client.getFile("TestKey12345");
      const r2 = await client.getFile("TestKey12345");
      expect(r1.from_cache).toBe(false);
      expect(r2.from_cache).toBe(true);
      expect(fileCalls).toBe(1);

      const jobs = new FigmaJobManager({ jobsDir: join(tmp, "jobs"), fetchImpl: mockFetch });
      const outDir = join(tmp, "exports");
      const started = jobs.startExportBatch(client, {
        file_key: "TestKey12345",
        node_ids: ["1:2", "1:3"],
        format: "png",
        scale: 2,
        output_dir: outDir,
      });
      const finished = await jobs.waitForJob(started.job_id, 5_000);
      expect(finished?.state).toBe("done");
      expect(finished?.assets?.length).toBe(2);
      expect(finished?.manifest_path && existsSync(finished.manifest_path)).toBe(true);
      const manifest = JSON.parse(readFileSync(finished!.manifest_path!, "utf8"));
      expect(manifest.assets[0].sha256).toHaveLength(64);
    } finally {
      if (prevKey === undefined) delete process.env.FIGMA_API_KEY;
      else process.env.FIGMA_API_KEY = prevKey;
    }
  });
});
