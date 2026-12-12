import { expect, test, describe, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, linkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { classify, inheritFromRoot, isDeletableTarget, isAllowedPath } from "../src/disk/policy";
import { buildPlan, planId, type PlanItem } from "../src/disk/plan";
import { applyPlan } from "../src/disk/apply";
import { scanTree, scanBaobabTree, findBaobabScanner, type Entry, type ScanResult } from "../src/disk/scan";
import { runDiskView } from "../src/disk/service";
import { runDiskDuplicates } from "../src/disk/duplicates";
import { loadPlan } from "../src/disk/plan";

function asScan(root: string, items: PlanItem[]): ScanResult {
  return {
    root,
    entries: items.map((item) => ({ ...item, name: item.path.split("/").pop() ?? "" })) as Entry[],
    truncated: false,
    duration_ms: 1,
  };
}

const base = mkdtempSync(join(tmpdir(), "disk-test-"));
const outsideRoot = mkdtempSync(join(tmpdir(), "disk-test-outside-"));
const roots = [base];
const env = { CODEX_WEB_HTTP_HOME: join(base, "state"), ISYMCP_DISK_ROOTS: base };

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
  rmSync(outsideRoot, { recursive: true, force: true });
});

function fixture(name: string, bytes: number): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "blob.bin"), Buffer.alloc(bytes, 7));
  return dir;
}

describe("policy", () => {
  test("classifies regenerable build and cache paths, keeps git and toolchains", () => {
    expect(classify("/x/node_modules").risk).toBe("regenerable");
    expect(classify("/x/node_modules").regenerate).toBeTruthy();
    expect(classify("/x/.zig-cache").risk).toBe("regenerable");
    expect(classify("/x/.cache").risk).toBe("safe");
    expect(classify("/x/__pycache__").risk).toBe("safe");
    expect(classify("/x/.git").risk).toBe("keep");
    expect(classify("/x/.git/objects").risk).toBe("keep");
    expect(classify("/x/sub/.git/refs").risk).toBe("keep");
    expect(classify("/x/.cargo").risk).toBe("keep");
    expect(classify("/x/.rustup").risk).toBe("keep");
    expect(classify("/x/whatever").risk).toBe("review");
  });

  test("children of a cache/build root inherit its class, explicit rules still win", () => {
    const child = { kind: "unknown" as const, risk: "review" as const, reason: "", regenerate: null };
    expect(inheritFromRoot("/opt/x/.cache", child)).toMatchObject({ kind: "cache", risk: "safe" });
    expect(inheritFromRoot("/opt/x/proj/node_modules", child)).toMatchObject({ kind: "build", risk: "regenerable" });
    // Una regla explícita (models) no se sobrescribe, y una raíz que no es cache/build tampoco hereda.
    const models = { kind: "data" as const, risk: "review" as const, reason: "", regenerate: null };
    expect(inheritFromRoot("/opt/x/.cache", models)).toBe(models);
    expect(inheritFromRoot("/opt/x", child)).toBe(child);
  });

  test("keeps deletion inside allowed roots and refuses shallow/system paths", () => {
    const target = join(base, "proj", "node_modules");
    expect(isAllowedPath(target, roots)).toBe(true);
    expect(isAllowedPath("/etc/passwd", roots)).toBe(false);
    expect(isDeletableTarget(target, roots).ok).toBe(true);
    expect(isDeletableTarget(base, roots).ok).toBe(false);
    expect(isDeletableTarget("/", roots).ok).toBe(false);
    expect(isDeletableTarget(join(base, "proj", ".git"), roots).ok).toBe(false);
    expect(isDeletableTarget(join(base, "..", "outside"), roots).ok).toBe(false);
  });
});

describe("plan", () => {
  test("prunes descendants when an ancestor is selected and never proposes keep", () => {
    const items = [
      { path: join(base, "a"), bytes: 500, kind: "build", risk: "regenerable", reason: "", regenerate: null },
      { path: join(base, "a", "node_modules"), bytes: 400, kind: "build", risk: "regenerable", reason: "", regenerate: null },
      { path: join(base, ".git"), bytes: 900, kind: "vcs", risk: "keep", reason: "", regenerate: null },
    ] as PlanItem[];
    const plan = buildPlan(asScan(base, items), { profile: "standard", minSize: 0, maxItems: 10 });
    expect(plan.items.map((item) => item.path)).toEqual([join(base, "a")]);
    expect(plan.total_bytes).toBe(500);
    expect(plan.plan_id).toMatch(/^[a-f0-9]{64}$/);
  });

  test("plan id is stable regardless of item order", () => {
    const a = { path: "/a", bytes: 1, kind: "build", risk: "safe", reason: "", regenerate: null } as PlanItem;
    const b = { path: "/b", bytes: 2, kind: "build", risk: "safe", reason: "", regenerate: null } as PlanItem;
    expect(planId([a, b])).toBe(planId([b, a]));
    expect(planId([a, b])).not.toBe(planId([a]));
  });

  test("profile=safe excludes build artifacts, aggressive includes review", () => {
    const entries = [
      { path: "/c", bytes: 1, kind: "cache", risk: "safe", reason: "", regenerate: null },
      { path: "/b", bytes: 1, kind: "build", risk: "regenerable", reason: "", regenerate: null },
      { path: "/r", bytes: 1, kind: "unknown", risk: "review", reason: "", regenerate: null },
    ] as PlanItem[];
    expect(buildPlan(asScan("/", entries), { profile: "safe", minSize: 0, maxItems: 9 }).items).toHaveLength(1);
    expect(buildPlan(asScan("/", entries), { profile: "standard", minSize: 0, maxItems: 9 }).items).toHaveLength(2);
    expect(buildPlan(asScan("/", entries), { profile: "aggressive", minSize: 0, maxItems: 9 }).items).toHaveLength(3);
  });

  test("a build dir with git-tracked files is not proposed as regenerable", () => {
    const repo = join(base, "repo");
    mkdirSync(join(repo, "dist"), { recursive: true });
    writeFileSync(join(repo, "dist", "index.js"), "console.log(1)\n");
    const git = (args: string[]) => Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });
    git(["init", "-q", repo]);
    git(["-C", repo, "add", "dist/index.js"]);
    const dist = {
      path: join(repo, "dist"),
      bytes: 100,
      kind: "build" as const,
      risk: "regenerable" as const,
      reason: "salida de build",
      regenerate: "npm run build",
    };
    const standard = buildPlan(asScan(repo, [dist]), { profile: "standard", minSize: 0, maxItems: 9 });
    expect(standard.items).toHaveLength(0);
    const aggressive = buildPlan(asScan(repo, [dist]), { profile: "aggressive", minSize: 0, maxItems: 9 });
    expect(aggressive.items[0]!.risk).toBe("review");
    expect(aggressive.items[0]!.reason).toContain("versionado");
  }, 120_000);
});

describe("apply", () => {
  test("dry-run reports would_remove and deletes nothing", () => {
    const dir = fixture("dry/node_modules", 4096);
    const plan = {
      plan_id: "a".repeat(64),
      created_at: "",
      root: base,
      depth: 1,
      profile: "standard" as const,
      min_size: 0,
      items: [{ path: dir, bytes: 4096, kind: "build" as const, risk: "regenerable" as const, reason: "", regenerate: "bun install" }],
      total_bytes: 4096,
      by_risk: {},
      scan_truncated: false,
      notes: [],
    };
    const receipt = applyPlan(plan, { confirm: false, env });
    expect(receipt.mode).toBe("dry_run");
    expect(receipt.results[0]!.status).toBe("would_remove");
    expect(existsSync(dir)).toBe(true);
  });

  test("confirm deletes only in-plan items inside allowed roots and writes a receipt", () => {
    const dir = fixture("real/node_modules", 4096);
    const outside = fixture("real/keepme", 4096);
    const plan = {
      plan_id: "b".repeat(64),
      created_at: "",
      root: base,
      depth: 1,
      profile: "standard" as const,
      min_size: 0,
      items: [{ path: dir, bytes: 4096, kind: "build" as const, risk: "regenerable" as const, reason: "", regenerate: null }],
      total_bytes: 4096,
      by_risk: {},
      scan_truncated: false,
      notes: [],
    };
    const receipt = applyPlan(plan, { confirm: true, env });
    expect(receipt.mode).toBe("applied");
    expect(receipt.results[0]!.status).toBe("removed");
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(outside)).toBe(true);
    expect(receipt.receipt_path && existsSync(receipt.receipt_path)).toBe(true);
  });

  test("refuses to delete build output that git tracks, even inside an approved root", () => {
    const repo = join(base, "tracked");
    mkdirSync(join(repo, "dist"), { recursive: true });
    writeFileSync(join(repo, "dist", "app.js"), "x\n");
    Bun.spawnSync(["git", "init", "-q", repo], { stdout: "pipe", stderr: "pipe" });
    Bun.spawnSync(["git", "-C", repo, "add", "dist/app.js"], { stdout: "pipe", stderr: "pipe" });
    const plan = {
      plan_id: "d".repeat(64),
      created_at: "",
      root: base,
      depth: 1,
      profile: "aggressive" as const,
      min_size: 0,
      items: [{ path: join(repo, "dist"), bytes: 1, kind: "build" as const, risk: "regenerable" as const, reason: "", regenerate: null }],
      total_bytes: 1,
      by_risk: {},
      scan_truncated: false,
      notes: [],
    };
    const receipt = applyPlan(plan, { confirm: true, env });
    expect(receipt.results[0]!.status).toBe("denied");
    expect(receipt.results[0]!.reason).toContain("versionado");
    expect(existsSync(join(repo, "dist", "app.js"))).toBe(true);
  });

  test("denies a path outside the allowlist even if present in the plan", () => {
    const outsideFile = join(outsideRoot, "keep.txt");
    writeFileSync(outsideFile, "do-not-delete\n");
    const plan = {
      plan_id: "c".repeat(64),
      created_at: "",
      root: base,
      depth: 1,
      profile: "aggressive" as const,
      min_size: 0,
      items: [{ path: outsideFile, bytes: 1, kind: "unknown" as const, risk: "review" as const, reason: "", regenerate: null }],
      total_bytes: 1,
      by_risk: {},
      scan_truncated: false,
      notes: [],
    };
    const receipt = applyPlan(plan, { confirm: true, env });
    expect(receipt.results[0]!.status).toBe("denied");
    expect(existsSync(outsideFile)).toBe(true);
  });
});

describe("scan", () => {
  test("finds directory sizes and sorts descending", async () => {
    const big = fixture("scan/big", 2 * 1024 * 1024);
    fixture("scan/small", 1024);
    const scan = await scanTree(join(base, "scan"), 1, 30_000);
    expect(scan.entries.length).toBeGreaterThanOrEqual(2);
    const first = scan.entries[0]!;
    expect(first.path).toBe(big);
    expect(first.bytes).toBeGreaterThanOrEqual(2 * 1024 * 1024);
    expect(scan.entries[0]!.bytes).toBeGreaterThanOrEqual(scan.entries[1]!.bytes);
  }, 120_000);

  test("scanBaobabTree returns hierarchical tree, elements, percent, ascii_tree, and largest_files", async () => {
    fixture("baobab/alpha/nested", 512 * 1024);
    fixture("baobab/beta", 128 * 1024);
    const hasZig = Boolean(findBaobabScanner());
    const res = await scanBaobabTree(join(base, "baobab"), { depth: 3, maxChildren: 10, topFiles: 5, minFileBytes: 1024 });
    expect(res.engine).toBe(hasZig ? "baobab_zig" : "du");
    expect(res.tree.children.length).toBeGreaterThanOrEqual(2);
    expect(res.tree.children[0]!.name).toBe("alpha");
    expect(res.tree.children[0]!.percent).toBeGreaterThan(50);
    expect(res.tree.children[0]!.children[0]!.name).toBe("nested");
    expect(res.largest_files.length).toBeGreaterThanOrEqual(2);
    expect(res.largest_files[0]!.bytes).toBeGreaterThanOrEqual(512 * 1024);
    expect(res.ascii_tree).toContain("alpha/");
    if (hasZig) {
      expect(res.tree.elements).toBeGreaterThanOrEqual(5);
      expect(res.tree.mtime).toBeGreaterThan(0);
    }
  }, 120_000);

  test("scanBaobabTree supports explicit du fallback", async () => {
    fixture("baobab_du/one", 64 * 1024);
    const res = await scanBaobabTree(join(base, "baobab_du"), { depth: 2, engine: "du" });
    expect(res.engine).toBe("du");
    expect(res.tree.children[0]!.name).toBe("one");
  }, 60_000);

  test("runDiskView returns structured tree and ascii_tree in chart=none mode on all platforms", async () => {
    fixture("view_none/heavy/cache", 256 * 1024);
    fixture("view_none/medium", 64 * 1024);
    const res = (await runDiskView({
      path: join(base, "view_none"),
      depth: 3,
      chart: "none",
      top_files: 5,
      min_file_size_mb: 0,
    })) as Record<string, any>;
    expect(res.ok).toBe(true);
    expect(res.chart).toBe("none");
    expect(res.ascii_tree).toContain("heavy/");
    expect(res.tree.children[0].name).toBe("heavy");
    expect(res._mcp_image).toBeUndefined();
  }, 120_000);

  const hasPycairo = (() => {
    const py = process.platform === "win32" ? "python" : "python3";
    const probe = Bun.spawnSync([py, "-c", "import cairo"], { stdout: "pipe", stderr: "pipe" });
    return probe.exitCode === 0;
  })();

  test.skipIf(!hasPycairo)("runDiskView renders valid Baobab ring and treemap PNGs with _mcp_image", async () => {
    fixture("view/heavy/cache", 256 * 1024);
    fixture("view/medium", 64 * 1024);
    const ringOut = join(base, "ring.png");
    const treeOut = join(base, "treemap.png");

    const ring = (await runDiskView({
      path: join(base, "view"),
      depth: 3,
      chart: "ring",
      top_files: 5,
      min_file_size_mb: 0,
      output: ringOut,
    })) as Record<string, any>;
    expect(ring.ok).toBe(true);
    expect(ring.chart).toBe("ring");
    expect(ring.image_path).toBe(ringOut);
    expect(existsSync(ringOut)).toBe(true);
    expect(ring._mcp_image?.mimeType).toBe("image/png");
    const ringBuf = Buffer.from(ring._mcp_image.data, "base64");
    expect(ringBuf.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");

    const treemap = (await runDiskView({
      path: join(base, "view"),
      depth: 3,
      chart: "treemap",
      output: treeOut,
    })) as Record<string, any>;
    expect(treemap.ok).toBe(true);
    expect(treemap.chart).toBe("treemap");
    expect(existsSync(treeOut)).toBe(true);
    const treeBuf = Buffer.from(treemap._mcp_image.data, "base64");
    expect(treeBuf.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  }, 120_000);
});

describe("duplicates", () => {
  test("detects exact duplicates, prefers keeping git-tracked copy, ignores hardlinks and different-content same-size files", async () => {
    const repo = join(base, "dup_repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, "backups"), { recursive: true });

    const payloadA = Buffer.alloc(32 * 1024);
    for (let i = 0; i < payloadA.length; i += 1) payloadA[i] = (i * 17 + 3) & 0xff;
    const payloadDiffMid = Buffer.from(payloadA);
    payloadDiffMid[16 * 1024] ^= 0xff;

    const trackedPath = join(repo, "src", "asset.bin");
    const untrackedCopy = join(repo, "backups", "asset_copy.bin");
    const diffSameSize = join(repo, "backups", "asset_diff.bin");
    const hardlinkPath = join(repo, "src", "asset_link.bin");

    writeFileSync(trackedPath, payloadA);
    writeFileSync(untrackedCopy, payloadA);
    writeFileSync(diffSameSize, payloadDiffMid);
    linkSync(trackedPath, hardlinkPath);

    Bun.spawnSync(["git", "init", "-q", repo], { stdout: "pipe", stderr: "pipe" });
    Bun.spawnSync(["git", "-C", repo, "add", "src/asset.bin"], { stdout: "pipe", stderr: "pipe" });
    Bun.spawnSync(["git", "-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"], {
      stdout: "pipe",
      stderr: "pipe",
    });

    const prevRoots = process.env.ISYMCP_DISK_ROOTS;
    const prevHome = process.env.CODEX_WEB_HTTP_HOME;
    process.env.ISYMCP_DISK_ROOTS = base;
    process.env.CODEX_WEB_HTTP_HOME = join(base, "state");
    try {
      const res = await runDiskDuplicates({
        path: repo,
        min_size_mb: 0.01,
        max_groups: 10,
        only_untracked: true,
        create_plan: true,
      });
      expect(res.ok).toBe(true);
      expect(res.groups).toHaveLength(1);
      const group = res.groups[0]!;
      expect(group.count).toBe(2); // hardlink excluded, diffSameSize excluded
      expect(group.bytes).toBe(32 * 1024);
      expect(group.wasted_bytes).toBe(32 * 1024);
      expect(group.suggested_keep).toBe(trackedPath);

      const keepCopy = group.copies.find((c) => c.path === trackedPath)!;
      const delCopy = group.copies.find((c) => c.path === untrackedCopy)!;
      expect(keepCopy.action).toBe("keep");
      expect(keepCopy.git_status).toBe("tracked_clean");
      expect(delCopy.action).toBe("remove");
      expect(delCopy.safe_to_delete).toBe(true);
      expect(delCopy.git_status).toBe("untracked");
      expect(res.ascii_summary).toContain("SIN COMMIT");

      expect(res.plan?.plan_id).toMatch(/^[a-f0-9]{64}$/);
      const loaded = loadPlan(res.plan!.plan_id, { CODEX_WEB_HTTP_HOME: join(base, "state") });
      expect(loaded?.items.map((i) => i.path)).toEqual([untrackedCopy]);

      // Verify JS fallback matches the same duplicate group
      const fallback = await runDiskDuplicates({
        path: repo,
        min_size_mb: 0.01,
        engine: "du",
      });
      expect(fallback.engine).toBe("du");
      expect(fallback.groups).toHaveLength(1);
      expect(fallback.groups[0]!.suggested_keep).toBe(trackedPath);
    } finally {
      if (prevRoots === undefined) delete process.env.ISYMCP_DISK_ROOTS;
      else process.env.ISYMCP_DISK_ROOTS = prevRoots;
      if (prevHome === undefined) delete process.env.CODEX_WEB_HTTP_HOME;
      else process.env.CODEX_WEB_HTTP_HOME = prevHome;
    }
  }, 120_000);
});
