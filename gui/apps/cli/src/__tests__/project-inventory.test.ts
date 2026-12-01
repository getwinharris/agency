import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  diagnoseLocalProject,
  runProjectInventory,
} from "../project-inventory.js";

vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    openSync: vi.fn(original.openSync),
    readSync: vi.fn(original.readSync),
    renameSync: vi.fn(original.renameSync),
  };
});

let parent: string;
let root: string;
let nested: string;

function file(path: string, contents = "discardable fixture"): void {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents);
}

function git(...args: string[]): void {
  execFileSync("git", args, { cwd: root, stdio: "pipe" });
}

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), "bapx-project-inventory-"));
  root = join(parent, "test-project");
  nested = join(root, "src", "nested");
  mkdirSync(nested, { recursive: true });
  git("init", "--quiet");
  file("src/nested/helper.ts", "no source text in a report");
  file("src/main.ts");
  file("docs/Guide with spaces.md");
  file("package.json", "{}");
  file(".env", "DO_NOT_SCAN=fixture");
  file("src/.env.production", "DO_NOT_SCAN=fixture");
  file("credentials/fixture.ts", "not authorized even if tracked");
  file("src/private-key.ts", "not authorized even if tracked");
  file("src/export.json", "not a known source manifest");
  file("public/image.svg", "not a source file in this phase");
  git("add", "-f", "--", ".");
  file("src/untracked.ts");
  writeFileSync(join(root, ".git", "fixture-marker"), "not inventory metadata");
});

afterEach(() => {
  vi.mocked(renameSync).mockReset();
  vi.unstubAllEnvs();
  rmSync(parent, { recursive: true, force: true });
});

const allowed = [
  "docs/Guide with spaces.md",
  "package.json",
  "src/main.ts",
  "src/nested/helper.ts",
];

describe("project-local inventory", () => {
  it("uses the repository enclosing the current nested directory and emits only stable path metadata", () => {
    const index = runProjectInventory("index", nested);
    expect(JSON.parse(index)).toEqual({
      schema: "bapx-project-inventory/v1",
      files: allowed,
    });
    expect(runProjectInventory("index", root)).toBe(index);
    const map = runProjectInventory("map", nested);
    expect(map).toContain("flowchart TD");
    expect(map).toContain("src/nested (1)");
    expect(map).not.toContain(parent);
    expect(map).not.toContain("no source text");
    expect(map).not.toContain("untracked");
    expect(existsSync(join(root, ".agents"))).toBe(false);
  });

  it("generates only reserved reports and checks missing or stale output without repairing it", () => {
    expect(() => runProjectInventory("check", nested)).toThrow(
      /stale|missing/i,
    );
    expect(existsSync(join(root, ".agents"))).toBe(false);
    runProjectInventory("generate", nested);
    const mapPath = join(root, ".agents", "map.mmd");
    const indexPath = join(root, ".agents", "index.json");
    expect(readFileSync(mapPath, "utf8")).toBe(
      runProjectInventory("map", root),
    );
    const original = readFileSync(indexPath, "utf8");
    runProjectInventory("check", root);
    file("src/added.ts");
    git("add", "--", "src/added.ts");
    expect(() => runProjectInventory("check", nested)).toThrow(/stale/i);
    expect(readFileSync(indexPath, "utf8")).toBe(original);
    runProjectInventory("generate", nested);
    expect(JSON.parse(readFileSync(indexPath, "utf8")).files).toContain(
      "src/added.ts",
    );
    runProjectInventory("check", nested);
  });

  it("detects a partial publication and lets generate repair it", async () => {
    runProjectInventory("generate", nested);
    const indexPath = join(root, ".agents", "index.json");
    const mapPath = join(root, ".agents", "map.mmd");
    const oldIndex = readFileSync(indexPath, "utf8");
    file("src/new-folder/addition.ts");
    git("add", "--", "src/new-folder/addition.ts");
    const real = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(renameSync)
      .mockImplementationOnce(real.renameSync)
      .mockImplementationOnce(() => {
        throw new Error("fixture second rename failed");
      });

    expect(() => runProjectInventory("generate", nested)).toThrow(
      /partially published/i,
    );
    expect(readFileSync(indexPath, "utf8")).toBe(oldIndex);
    expect(readFileSync(mapPath, "utf8")).toContain("src/new-folder");
    expect(() => runProjectInventory("check", root)).toThrow(/stale/i);
    runProjectInventory("generate", root);
    expect(runProjectInventory("check", root)).toMatch(/current/i);
  });

  it.skipIf(process.platform === "win32")(
    "rechecks the output directory before the second publication",
    async () => {
      runProjectInventory("generate", nested);
      file("src/next.ts");
      git("add", "--", "src/next.ts");
      const outside = join(parent, "outside");
      const agents = join(root, ".agents");
      const originalAgents = join(root, ".agents-original");
      mkdirSync(outside);
      const real = await vi.importActual<typeof import("node:fs")>("node:fs");
      vi.mocked(renameSync).mockImplementationOnce((source, target) => {
        real.renameSync(source, target);
        real.renameSync(agents, originalAgents);
        symlinkSync(outside, agents, "dir");
      });

      expect(() => runProjectInventory("generate", root)).toThrow(
        /partially published/i,
      );
      expect(existsSync(join(outside, "index.json"))).toBe(false);
      expect(vi.mocked(renameSync)).toHaveBeenCalledTimes(3); // two initial writes, then one before the swap
    },
  );

  it("will not overwrite either manually maintained report", () => {
    file(".agents/index.json", '{"handwritten":true}\n');
    expect(() => runProjectInventory("generate", nested)).toThrow(
      /refus|not generated/i,
    );
    expect(readFileSync(join(root, ".agents", "index.json"), "utf8")).toBe(
      '{"handwritten":true}\n',
    );
    expect(existsSync(join(root, ".agents", "map.mmd"))).toBe(false);
  });

  it("ignores Git environment overrides and fails outside a repository", () => {
    vi.stubEnv("GIT_INDEX_FILE", join(parent, "not-an-index"));
    vi.stubEnv("GIT_DIR", join(parent, "not-a-git-dir"));
    expect(JSON.parse(runProjectInventory("index", nested)).files).toEqual(
      allowed,
    );
    expect(() => runProjectInventory("index", parent)).toThrow(/repository/i);
  });

  it.skipIf(process.platform === "win32")(
    "excludes tracked and replaced symlinks and rejects symlinked output",
    () => {
      const outside = join(parent, "outside");
      mkdirSync(outside);
      writeFileSync(join(outside, "helper.ts"), "outside fixture content");
      symlinkSync(
        join(outside, "helper.ts"),
        join(root, "src", "tracked-link.ts"),
      );
      git("add", "--", "src/tracked-link.ts");
      rmSync(nested, { recursive: true });
      symlinkSync(outside, nested, "dir");
      file('src/untrusted"label.ts');
      git("add", "--", 'src/untrusted"label.ts');
      const index = JSON.parse(runProjectInventory("index", root));
      expect(index.files).toEqual(
        allowed.filter((path) => path !== "src/nested/helper.ts"),
      );

      const outputDir = join(root, ".agents");
      symlinkSync(outside, outputDir, "dir");
      expect(() => runProjectInventory("generate", root)).toThrow(
        /refus|unsafe/i,
      );
      expect(existsSync(join(outside, "map.mmd"))).toBe(false);
      rmSync(outputDir);
      mkdirSync(outputDir);
      symlinkSync(join(outside, "helper.ts"), join(outputDir, "map.mmd"));
      expect(() => runProjectInventory("generate", root)).toThrow(
        /refus|unsafe/i,
      );
      expect(() => runProjectInventory("check", root)).toThrow(/refus|unsafe/i);
      rmSync(join(outputDir, "map.mmd"));
      linkSync(join(outside, "helper.ts"), join(outputDir, "map.mmd"));
      expect(() => runProjectInventory("generate", root)).toThrow(
        /refus|unsafe/i,
      );
      expect(readFileSync(join(outside, "helper.ts"), "utf8")).toBe(
        "outside fixture content",
      );
    },
  );
});

describe("local project doctor", () => {
  const reserved = [".agents/map.mmd", ".agents/index.json"];

  it("reports both missing from a nested cwd without creating reports", () => {
    vi.mocked(openSync).mockClear();
    expect(diagnoseLocalProject({ cwd: nested })).toEqual({
      schema: "bapx-project-doctor/v1",
      selection: { kind: "local", root },
      status: "action_required",
      reason: "inventory_out_of_date",
      reports: reserved.map((path) => ({ path, status: "missing" })),
      next: "Run bapx-cli project inventory generate from this checkout.",
    });
    expect(vi.mocked(openSync)).not.toHaveBeenCalled();
    expect(existsSync(join(root, ".agents"))).toBe(false);
  });

  it("distinguishes missing from stale, prefers the canonical root, and never opens source paths", () => {
    runProjectInventory("generate", nested);
    expect(diagnoseLocalProject({ cwd: nested })).toEqual({
      schema: "bapx-project-doctor/v1",
      selection: { kind: "local", root },
      status: "healthy",
      reason: null,
      reports: reserved.map((path) => ({ path, status: "healthy" })),
      next: null,
    });
    rmSync(join(root, reserved[0]!));
    const indexPath = join(root, reserved[1]!);
    const before = readFileSync(indexPath);
    file(
      "src/new-folder/changed.ts",
      "secret-looking source bytes not read by doctor",
    );
    git("add", "--", "src/new-folder/changed.ts");
    vi.mocked(openSync).mockClear();
    const result = diagnoseLocalProject({ cwd: nested });
    expect(result.selection).toEqual({ kind: "local", root });
    expect(result.reports).toEqual([
      { path: reserved[0], status: "missing" },
      { path: reserved[1], status: "stale" },
    ]);
    expect(result.status).toBe("action_required");
    expect(vi.mocked(openSync).mock.calls.map(([path]) => path)).toEqual([
      indexPath,
    ]);
    expect(readFileSync(indexPath)).toEqual(before);
    expect(existsSync(join(root, reserved[0]!))).toBe(false);
  });

  it("blocks non-generated output without opening beyond the marker prefix", () => {
    file(reserved[0]!, "unrelated handwritten file " + "x".repeat(6_000));
    vi.mocked(readSync).mockClear();
    const result = diagnoseLocalProject({ cwd: nested });
    expect(result.status).toBe("blocked");
    expect(result.reason).toBe("inventory_unavailable");
    expect(result.reports).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("handwritten");
    const reads = vi.mocked(readSync).mock.calls;
    expect(reads).toHaveLength(1);
    expect((reads[0]![1] as Buffer).length).toBeLessThan(100);
    expect(existsSync(join(root, reserved[1]!))).toBe(false);
  });

  it("returns a fixed managed refusal before inspecting any Git root", () => {
    const managed = diagnoseLocalProject({
      cwd: join(parent, "does-not-exist"),
      managedSelection: true,
    });
    expect(managed).toMatchObject({
      selection: { kind: "managed", root: null },
      status: "blocked",
      reason: "managed_selection_unsupported",
      reports: [],
    });
    expect(JSON.stringify(managed)).not.toContain(parent);
    expect(diagnoseLocalProject({ cwd: parent })).toMatchObject({
      selection: { kind: "local", root: null },
      status: "blocked",
      reason: "local_git_unavailable",
      reports: [],
    });
  });
});
