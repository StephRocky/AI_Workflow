import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENTS_BLOCK_END,
  AGENTS_BLOCK_START,
  MAX_ARCHIVE_FILE_BYTES,
  WfError,
  assertSafeRelativePath,
  atomicWriteFile,
  bundlePack,
  createDeterministicTarGz,
  createTask,
  doctorProject,
  ensureDirSafe,
  extractTarGzSafe,
  generateFromTemplate,
  initPack,
  initProject,
  normalizeLocale,
  parseSourceUri,
  parseYamlStrict,
  readBufferSafe,
  registerPortableFile,
  removeManagedBlock,
  resolvePack,
  runCli,
  sha256Hex,
  syncProject,
  uninstallProject,
  upsertManagedBlock,
  validatePack,
  withFileLock,
} from "../src/index.js";
import { writeStagedFile } from "../src/staging.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const STARTER_PACK = path.join(REPO_ROOT, "packs", "starter");

const tempDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ai-wf-test-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function rewriteTarChecksum(header: Buffer): void {
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (let index = 0; index < 512; index++) sum += header[index] ?? 0;
  header.write(sum.toString(8).padStart(6, "0"), 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
}

function gitFixture(dir: string): void {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  execFileSync("git", ["add", "."], { cwd: dir });
  const tree = execFileSync("git", ["write-tree"], { cwd: dir, encoding: "utf8" }).trim();
  const commit = execFileSync("git", ["commit-tree", tree, "-m", "v1.0.0"], {
    cwd: dir,
    encoding: "utf8",
  }).trim();
  execFileSync("git", ["update-ref", "HEAD", commit], { cwd: dir });
  execFileSync("git", ["tag", "v1.0.0", commit], { cwd: dir });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Zero-opinion Pack validation & protocol integrity", () => {
  it("validates bundled starter pack with full config reference and multiple generators", () => {
    const starterReport = validatePack(STARTER_PACK);
    expect(starterReport.ok).toBe(true);
    expect(starterReport.pack_name).toBe("starter");

    const project = mkTmp("starter-project");
    initProject(project, { packSource: `file:${STARTER_PACK}` });
    expect(fs.existsSync(path.join(project, "docs/README.md"))).toBe(true);
    expect(fs.existsSync(path.join(project, ".ai-workflow/config.yaml"))).toBe(true);
    expect(fs.existsSync(path.join(project, ".ai-workflow/roles/builder.md"))).toBe(true);

    const task = createTask(project, "feat-1", { title: "示例任务" });
    expect(task.generator).toBe("task");
    expect(fs.existsSync(path.join(task.output_dir, "00-state.yaml"))).toBe(true);

    const adr = generateFromTemplate(project, "adr", "001", { title: "零假设架构" });
    expect(adr.generator).toBe("adr");
    expect(fs.readFileSync(path.join(adr.output_dir, "00-decision.md"), "utf8")).toContain(
      "# ADR-001：零假设架构",
    );
    expect(doctorProject(project).ok).toBe(true);
  });

  it("supports a bare minimal zero-concept Pack with zero implicit docs/human or docs/archive assumptions", () => {
    const ws = mkTmp("bare-pack");
    const packDir = path.join(ws, "bare");
    fs.mkdirSync(path.join(packDir, "content"), { recursive: true });
    fs.writeFileSync(
      path.join(packDir, "pack.yaml"),
      `schema_version: 2
name: "bare-guide"
version: "1.0.0"
description: "Minimal single-file guide pack"
`,
    );
    fs.writeFileSync(path.join(packDir, "content", "guide.md"), "# Just a guide\n");

    expect(validatePack(packDir).ok).toBe(true);

    const project = path.join(ws, "app");
    initProject(project, { packSource: `file:${packDir}` });
    expect(fs.existsSync(path.join(project, ".ai-workflow/guide.md"))).toBe(true);
    expect(fs.existsSync(path.join(project, ".ai-workflow/config.yaml"))).toBe(false);
    expect(fs.existsSync(path.join(project, "docs"))).toBe(false);

    const agents = fs.readFileSync(path.join(project, "AGENTS.md"), "utf8");
    expect(agents).toContain("bare-guide v1.0.0");
    expect(agents).not.toContain("docs/archive");
    expect(agents).not.toContain("roster");

    const gitignore = fs.readFileSync(path.join(project, ".gitignore"), "utf8");
    expect(gitignore).toContain(".ai-workflow/");
    expect(gitignore).not.toContain("docs/human");
    expect(gitignore).not.toContain("docs/archive");
    expect(gitignore).not.toContain("docs/wip");
    expect(doctorProject(project).ok).toBe(true);
  });

  it("creates a manifest-only Pack that can be validated, bundled and installed", () => {
    const ws = mkTmp("manifest-only");
    const pack = path.join(ws, "pack");
    const output: string[] = [];
    const code = runCli(["pack", "init", "pack", "--name", "blank", "--json"], {
      cwd: ws,
      stdout: (line) => output.push(line),
      stderr: (line) => output.push(line),
    });
    expect(code).toBe(0);
    expect(JSON.parse(output.join("\n"))).toMatchObject({ ok: true, created_files: ["pack.yaml"] });
    expect(fs.readdirSync(pack)).toEqual(["pack.yaml"]);
    const manifest = path.join(pack, "pack.yaml");
    const original = fs.readFileSync(manifest, "utf8");
    expect(parseYamlStrict(original, manifest)).toEqual({
      schema_version: 2,
      name: "blank",
      version: "0.1.0",
      description: "Custom AI workflow pack.",
    });
    expect(() => initPack(pack)).toThrow(expect.objectContaining({ code: "ERR_PACK_EXISTS" }));
    expect(fs.readFileSync(manifest, "utf8")).toBe(original);
    expect(validatePack(pack).ok).toBe(true);
    const bundle = bundlePack(pack, { outFile: path.join(ws, "blank.tgz") });
    expect(bundle.file_count).toBe(1);
    const project = path.join(ws, "app");
    const cacheDir = path.join(ws, "cache");
    initProject(project, { packSource: `tgz:${bundle.output_path}`, cacheDir });
    expect(fs.readdirSync(path.join(project, ".ai-workflow"))).toEqual([".lock.json"]);
    expect(fs.existsSync(path.join(project, "docs"))).toBe(false);
    expect(doctorProject(project, { cacheDir }).ok).toBe(true);
  });

  it("rejects missing declared assets, reserved config.yaml, marker injection, and prototype pollution", () => {
    const ws = mkTmp("invalid-packs");

    // Missing entry file
    const p1 = path.join(ws, "bad-entry");
    initPack(p1, { name: "bad-entry" });
    fs.appendFileSync(path.join(p1, "pack.yaml"), "entry: {file: entry.md}\ncontent_dir: assets\n");
    const r1 = validatePack(p1);
    expect(r1.ok).toBe(false);
    expect(r1.diagnostics.some((d) => d.code === "PACK_MISSING_FILE")).toBe(true);
    expect(r1.diagnostics).toContainEqual(
      expect.objectContaining({ code: "PACK_MISSING_DIR", path: "assets" }),
    );

    // Reserved config.yaml inside content_dir
    const p2 = path.join(ws, "reserved-config");
    initPack(p2, { name: "reserved-config" });
    fs.mkdirSync(path.join(p2, "content"));
    fs.writeFileSync(path.join(p2, "content", "Config.YAML"), "hijack: true\n");
    const r2 = validatePack(p2);
    expect(r2.ok).toBe(false);
    expect(r2.diagnostics.some((d) => d.code === "ERR_RESERVED_FILE")).toBe(true);

    // Managed block marker injection inside entry
    const p3 = path.join(ws, "marker-inject");
    initPack(p3, { name: "marker-inject" });
    fs.appendFileSync(path.join(p3, "pack.yaml"), "entry: {file: entry.md}\n");
    fs.writeFileSync(path.join(p3, "entry.md"), `hello\n${AGENTS_BLOCK_END}\ninjected\n`);
    const r3 = validatePack(p3);
    expect(r3.ok).toBe(false);
    expect(r3.diagnostics.some((d) => d.code === "ERR_MANAGED_BLOCK_CORRUPT")).toBe(true);

    // Prototype pollution key in config
    const p4 = path.join(ws, "proto-pollute");
    fs.mkdirSync(path.join(p4, "content"), { recursive: true });
    fs.writeFileSync(path.join(p4, "content", "a.md"), "ok\n");
    fs.writeFileSync(
      path.join(p4, "pack.yaml"),
      "schema_version: 2\nname: proto-pollute\nversion: 1.0.0\ndescription: x\nconfig:\n  __proto__:\n    polluted: true\n",
    );
    const r4 = validatePack(p4);
    expect(r4.ok).toBe(false);
    expect(r4.diagnostics.some((d) => d.code === "ERR_SCHEMA")).toBe(true);
  });
});

describe("Four-layer immutable prototype inheritance (Master -> Org -> Project -> Personal)", () => {
  it("deep-merges free-form config across 4 layers and applies exact/append file overlays cleanly", () => {
    const ws = mkTmp("four-layers");
    // Layer 2: Org Pack extending Layer 1 (starter)
    const orgPackDir = path.join(ws, "fintech-pack");
    fs.mkdirSync(path.join(orgPackDir, "content", "roles"), { recursive: true });
    fs.writeFileSync(
      path.join(orgPackDir, "pack.yaml"),
      `schema_version: 2
name: "fintech-corp"
version: "1.2.0"
description: "FinTech Corp derived pack"
extends:
  - source: "file:${STARTER_PACK}"
config:
  compliance: "pci-dss"
  roster:
    sec-auditor:
      - "corp-auditor"
generators:
  task:
    default_vars:
      LEVEL: "L"
      NEEDS_AUDIT: true
`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(orgPackDir, "content", "constitution.md"),
      "# FinTech Corp 宪法\n资金链路必须幂等。",
      "utf8",
    );
    fs.writeFileSync(
      path.join(orgPackDir, "content", "roles", "sec-auditor.md"),
      "# 安全合规审计岗\n核验资金接口幂等键。",
      "utf8",
    );

    expect(validatePack(orgPackDir).ok).toBe(true);

    // Layer 3: Project instance + .ai-project.yaml config + .ai-overrides/
    const projectDir = path.join(ws, "payment-service");
    initProject(projectDir, {
      packSource: `file:${orgPackDir}`,
      config: {
        service_tier: "tier-0",
        roster: {
          builder: ["team-builder"],
        },
      },
    });

    fs.mkdirSync(path.join(projectDir, ".ai-overrides", "templates", "task"), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, ".ai-overrides", "constitution.append.md"),
      "## Payment Service 项目补充红线\n- 所有清结算脚本必须幂等回滚。\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(projectDir, ".ai-overrides", "templates", "task", "99-payment-checklist.md"),
      "# Payment Checklist ({{ID}})\nLevel: {{LEVEL}}, Owner: {{OWNER}}\n",
      "utf8",
    );

    // Layer 4: Personal local config + .ai-overrides.local/
    fs.mkdirSync(path.join(projectDir, ".ai-overrides.local", "roles"), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, ".ai-overrides.local", "roles", "reviewer.append.md"),
      "## 个人偏好\n- 先给结论再列细节。\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(projectDir, ".ai-project.local.yaml"),
      `config:
  roster:
    reviewer:
      - "local-codex"
  personal_note: "concise"
`,
      "utf8",
    );

    // Before sync, doctor detects drift
    expect(doctorProject(projectDir).ok).toBe(false);
    expect(doctorProject(projectDir).diagnostics.some((d) => d.code === "PACK_DRIFT")).toBe(true);

    // Sync compiles all 4 layers cleanly
    syncProject(projectDir);
    expect(doctorProject(projectDir).ok).toBe(true);

    const compiledConfig = parseYamlStrict(
      fs.readFileSync(path.join(projectDir, ".ai-workflow", "config.yaml"), "utf8"),
      "config.yaml",
    );
    expect(compiledConfig).toEqual({
      compliance: "pci-dss",
      personal_note: "concise",
      roster: {
        builder: ["team-builder"],
        reviewer: ["local-codex"],
        "sec-auditor": ["corp-auditor"],
      },
      service_tier: "tier-0",
    });

    const compiledConst = fs.readFileSync(
      path.join(projectDir, ".ai-workflow", "constitution.md"),
      "utf8",
    );
    expect(compiledConst).toContain("FinTech Corp 宪法");
    expect(compiledConst).toContain("Payment Service 项目补充红线");

    const compiledReviewer = fs.readFileSync(
      path.join(projectDir, ".ai-workflow", "roles", "reviewer.md"),
      "utf8",
    );
    expect(compiledReviewer).toContain("先给结论再列细节");

    // Generator uses merged templates (including .ai-overrides/) & merged default_vars
    const task = generateFromTemplate(projectDir, "task", "pay-001", {
      title: "支付清算重构",
      vars: { owner: "alice" },
    });
    const checklist = fs.readFileSync(
      path.join(task.output_dir, "99-payment-checklist.md"),
      "utf8",
    );
    expect(checklist).toContain("# Payment Checklist (pay-001)");
    expect(checklist).toContain("Level: L, Owner: alice");
  });

  it("detects circular pack extends and fails closed with exitCode 2", () => {
    const ws = mkTmp("cycle");
    const packA = path.join(ws, "pack-a");
    const packB = path.join(ws, "pack-b");
    initPack(packA, { name: "pack-a", extendsSource: `file:${packB}` });
    initPack(packB, { name: "pack-b", extendsSource: `file:${packA}` });

    expect(() => resolvePack({ source: `file:${packA}` }, { baseDir: ws })).toThrowError(WfError);
    try {
      resolvePack({ source: `file:${packA}` }, { baseDir: ws });
    } catch (err) {
      expect((err as WfError).code).toBe("ERR_CIRCULAR_EXTENDS");
      expect((err as WfError).exitCode).toBe(2);
    }
  });

  it("merges partial generators and nested config across three pack layers", () => {
    const workspace = mkTmp("merge-boundary");
    const base = path.join(workspace, "base");
    const middle = path.join(workspace, "middle");
    const leaf = path.join(workspace, "leaf");
    initPack(base, { name: "base" });
    fs.appendFileSync(
      path.join(base, "pack.yaml"),
      "content_dir: materials\nentry: Base entry\ngitignore: [base.tmp]\ngenerators:\n  task:\n    output_dir: work/base\n    templates_dir: templates/task\n    default_vars: { PHASE: 1-plan }\n",
    );
    const templates = path.join(base, "materials", "templates", "task");
    fs.mkdirSync(templates, { recursive: true });
    fs.writeFileSync(path.join(templates, "guide.md"), "# {{TITLE}}\n");
    initPack(middle, { name: "middle", extendsSource: "file:../base" });
    fs.mkdirSync(leaf);
    fs.appendFileSync(
      path.join(middle, "pack.yaml"),
      "generators:\n  task:\n    default_vars: { TRACK: fast }\nconfig:\n  nested: { a: 1, b: 2 }\n",
    );
    fs.writeFileSync(
      path.join(leaf, "pack.yaml"),
      "schema_version: 2\nname: leaf\nversion: 1.0.0\ndescription: fixture\nextends: ['file:../middle']\ngenerators:\n  task:\n    output_dir: work/wip\nconfig:\n  nested: { b: 20, c: 30 }\n",
    );
    const resolved = resolvePack({ source: `file:${leaf}` }, { baseDir: workspace });
    expect(resolved.manifest).toMatchObject({
      content_dir: "materials",
      entry: "Base entry",
      gitignore: ["base.tmp"],
    });
    expect(resolved.manifest.generators?.task).toMatchObject({
      output_dir: "work/wip",
      templates_dir: "templates/task",
      default_vars: { PHASE: "1-plan", TRACK: "fast" },
    });
    expect(resolved.manifest.config).toMatchObject({
      nested: { a: 1, b: 20, c: 30 },
    });
    expect(validatePack(leaf).ok).toBe(true);
  });
});

describe("Source-agnostic pack protocols (git, tgz, npm, file)", () => {
  it("resolves a versioned private git pack via git+file://#v1.0.0", () => {
    const ws = mkTmp("git-proto");
    const gitPack = path.join(ws, "corp-git-pack");
    const cacheDir = path.join(ws, "cache");
    initPack(gitPack, { name: "corp-git" });
    gitFixture(gitPack);

    const projectDir = path.join(ws, "app");
    const init = initProject(projectDir, {
      packSource: `git+file://${gitPack}#v1.0.0`,
      cacheDir,
    });

    expect(init.sync.pack_name).toBe("corp-git");
    const lock = JSON.parse(
      fs.readFileSync(path.join(projectDir, ".ai-workflow", ".lock.json"), "utf8"),
    );
    expect(lock.sources[0].protocol).toBe("git");
    expect(lock.sources[0].ref).toBe("v1.0.0");
    expect(lock.sources[0].commit).toMatch(/^[a-f0-9]{40}$/);
    expect(doctorProject(projectDir, { cacheDir }).ok).toBe(true);
  });

  it("bundles deterministic offline .tgz, verifies SHA-256, and rejects symlink entries", () => {
    const ws = mkTmp("tgz-proto");
    const cacheDir = path.join(ws, "cache");
    const out1 = path.join(ws, "a.tgz");
    const out2 = path.join(ws, "b.tgz");

    const b1 = bundlePack(STARTER_PACK, { outFile: out1, cacheDir });
    const b2 = bundlePack(STARTER_PACK, { outFile: out2, cacheDir });
    expect(b1.sha256).toBe(b2.sha256);
    expect(fs.readFileSync(out1).equals(fs.readFileSync(out2))).toBe(true);

    const resolved = resolvePack(
      { source: `tgz:${out1}`, sha256: b1.sha256 },
      { baseDir: ws, cacheDir },
    );
    expect(resolved.manifest.name).toBe("starter");

    expect(() =>
      resolvePack({ source: `tgz:${out1}`, sha256: "0".repeat(64) }, { baseDir: ws, cacheDir }),
    ).toThrowError(/SHA-256 mismatch/);

    const header = Buffer.alloc(512, 0);
    header.write("evil-link", 0, 100, "utf8");
    header.write("0000777\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write("00000000000\0", 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header[156] = 0x32; // symlink
    header.write("ustar", 257, 5, "ascii");
    rewriteTarChecksum(header);
    const evilGz = zlib.gzipSync(Buffer.concat([header, Buffer.alloc(1024, 0)]));

    expect(() => extractTarGzSafe(evilGz, path.join(ws, "out"))).toThrowError(/link entry/);
  });

  it("resolves a corporate private npm pack from node_modules", () => {
    const ws = mkTmp("npm-proto");
    const pkgDir = path.join(ws, "node_modules", "@corp", "wf-pack");
    initPack(pkgDir, { name: "corp-npm-pack" });

    const resolved = resolvePack({ source: "npm:@corp/wf-pack" }, { baseDir: ws });
    expect(resolved.manifest.name).toBe("corp-npm-pack");
  });
});

describe("Non-software Packs, BOM/CRLF safety, i18n, and CLI dual UX", () => {
  it("supports a completely non-software video studio pack with custom content_dir, scaffold_dir, and episode generator", () => {
    const ws = mkTmp("video-pack");
    const packDir = path.join(ws, "video-studio");
    fs.mkdirSync(path.join(packDir, "playbook", "templates", "episode"), { recursive: true });
    fs.mkdirSync(path.join(packDir, "scaffold", "scripts"), { recursive: true });

    fs.writeFileSync(
      path.join(packDir, "pack.yaml"),
      `schema_version: 2
name: "video-studio"
version: "1.0.0"
description: "Video production workflow"
content_dir: "playbook"
scaffold_dir: "scaffold"
entry: "> Video Studio Workflow: see .ai-workflow/director.md"
gitignore:
  - "episodes/wip/*"
  - "footage/raw/*"
config:
  channel: "youtube"
  format: "4K"
generators:
  episode:
    output_dir: "episodes/wip"
    templates_dir: "templates/episode"
    default_vars:
      FORMAT: "4K"
`,
    );
    fs.writeFileSync(path.join(packDir, "playbook", "director.md"), "# 制片导演手册\n原片只读。\n");
    fs.writeFileSync(
      path.join(packDir, "playbook", "templates", "episode", "shotlist.md"),
      "# {{TITLE}} ({{ID}})\nFormat: {{FORMAT}}\n",
    );
    fs.writeFileSync(
      path.join(packDir, "scaffold", "scripts", "README.md.tmpl"),
      "# Scripts for {{PROJECT_NAME}} ({{DATE}})\n",
    );

    const projectDir = path.join(ws, "season-1");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "AGENTS.md"), "# Season 1\nCamera: FX3\n", "utf8");
    fs.writeFileSync(path.join(projectDir, ".gitignore"), "\uFEFF*.mov\r\n", "utf8");

    initProject(projectDir, { packSource: `file:${packDir}` });

    expect(fs.existsSync(path.join(projectDir, "scripts", "README.md"))).toBe(true);
    expect(fs.readFileSync(path.join(projectDir, "AGENTS.md"), "utf8")).toContain(
      "Video Studio Workflow",
    );
    expect(fs.readFileSync(path.join(projectDir, "AGENTS.md"), "utf8")).toContain("Camera: FX3");

    const gitignoreRaw = fs.readFileSync(path.join(projectDir, ".gitignore"), "utf8");
    expect(gitignoreRaw.startsWith("\uFEFF")).toBe(true);
    expect(gitignoreRaw).toContain("\r\n");
    expect(gitignoreRaw).toContain(".ai-workflow/");
    expect(gitignoreRaw).toContain("footage/raw/*");

    const ep = generateFromTemplate(projectDir, "episode", "ep-01", {
      title: "第一期",
      vars: { format: "8K" },
    });
    expect(fs.readFileSync(path.join(ep.output_dir, "shotlist.md"), "utf8")).toContain(
      "Format: 8K",
    );
    expect(doctorProject(projectDir).ok).toBe(true);

    // Control path inside scaffold is blocked
    fs.writeFileSync(path.join(packDir, "scaffold", "AGENTS.md"), "hijack");
    expect(() =>
      initProject(path.join(ws, "victim"), { packSource: `file:${packDir}` }),
    ).toThrowError(/protected control path/);
  });

  it("normalizes supported locales and rejects unsupported locales cleanly", () => {
    expect(normalizeLocale("zh")).toBe("zh");
    expect(normalizeLocale("zh-CN")).toBe("zh");
    expect(() => normalizeLocale("fr-FR")).toThrowError(/unsupported locale/);

    const ws = mkTmp("locale-check");
    const projectDir = path.join(ws, "app");
    initProject(projectDir, { packSource: `file:${STARTER_PACK}` });
    fs.appendFileSync(path.join(projectDir, ".ai-project.yaml"), 'locale: "zh-CN"\n');
    syncProject(projectDir);
    expect(doctorProject(projectDir).ok).toBe(true);

    fs.writeFileSync(path.join(projectDir, ".ai-project.local.yaml"), 'locale: "es"\n');
    const badLocale = doctorProject(projectDir);
    expect(badLocale.ok).toBe(false);
    expect(badLocale.diagnostics.some((d) => d.code === "ERR_UNSUPPORTED_LOCALE")).toBe(true);
  });

  it("rejects symlink escape on managed AGENTS.md and binary .gitignore", () => {
    const ws = mkTmp("security");
    const outsideFile = path.join(ws, "outside.md");
    fs.writeFileSync(outsideFile, "secret", "utf8");

    const projectDir = path.join(ws, "victim");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.symlinkSync(outsideFile, path.join(projectDir, "AGENTS.md"));

    expect(() => initProject(projectDir, { packSource: `file:${STARTER_PACK}` })).toThrowError(
      WfError,
    );

    const project2 = path.join(ws, "bin-proj");
    fs.mkdirSync(project2, { recursive: true });
    fs.writeFileSync(path.join(project2, ".gitignore"), Buffer.from([0x00, 0xff, 0x01]));
    expect(() => initProject(project2, { packSource: `file:${STARTER_PACK}` })).toThrowError(
      /binary file/,
    );
  });

  it("returns structured JSON and exact exit codes for init, new, task, doctor, and errors", () => {
    const ws = mkTmp("cli-ux");
    const projectDir = path.join(ws, "demo");
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      stdout: (s: string) => out.push(s),
      stderr: (s: string) => err.push(s),
      cwd: ws,
    };

    const metadata = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    expect(runCli(["--version", "--json"], io)).toBe(0);
    expect(JSON.parse(out.at(-1) ?? "{}")).toEqual({ version: metadata.version });

    const badArgs = runCli(["init", projectDir, "--json"], io);
    expect(badArgs).toBe(2);
    expect(JSON.parse(out.at(-1) ?? "{}").error.code).toBe("ERR_MISSING_ARG");

    const okInit = runCli(["init", projectDir, "--pack", `file:${STARTER_PACK}`, "--json"], io);
    expect(okInit).toBe(0);
    expect(JSON.parse(out.at(-1) ?? "{}").ok).toBe(true);

    const okTask = runCli(
      ["task", "feat-1", projectDir, "--title", "登录页", "--var", "phase=2-impl", "--json"],
      io,
    );
    expect(okTask).toBe(0);
    expect(JSON.parse(out.at(-1) ?? "{}").ok).toBe(true);

    const okNewAdr = runCli(
      [
        "new",
        "adr",
        "001",
        projectDir,
        "--title",
        "微内核边界",
        "--var",
        "status=accepted",
        "--json",
      ],
      io,
    );
    expect(okNewAdr).toBe(0);
    expect(JSON.parse(out.at(-1) ?? "{}").generator).toBe("adr");

    const okDoctor = runCli(["doctor", projectDir, "--json"], io);
    expect(okDoctor).toBe(0);
    expect(JSON.parse(out.at(-1) ?? "{}").ok).toBe(true);

    // Tampering with .ai-workflow triggers exit code 1 (health check failure)
    fs.writeFileSync(path.join(projectDir, ".ai-workflow", "constitution.md"), "tampered\n");
    const drifted = runCli(["doctor", projectDir, "--json"], io);
    expect(drifted).toBe(1);
    expect(JSON.parse(out.at(-1) ?? "{}").ok).toBe(false);

    // Sync restores cleanly
    const okSync = runCli(["sync", projectDir, "--json"], io);
    expect(okSync).toBe(0);
    expect(runCli(["doctor", projectDir, "--json"], io)).toBe(0);

    // Duplicate --var key rejected with exit code 2
    const dupVar = runCli(
      ["task", "feat-2", projectDir, "--var", "a=1", "--var", "A=2", "--json"],
      io,
    );
    expect(dupVar).toBe(2);
    expect(JSON.parse(out.at(-1) ?? "{}").error.code).toBe("ERR_INVALID_VAR");
    const reservedVar = runCli(["task", "feat-2", projectDir, "--var", "id=other", "--json"], io);
    expect(reservedVar).toBe(2);
    expect(JSON.parse(out.at(-1) ?? "{}").error.message).toContain('variable "ID"');

    // Pack validate & bundle CLI
    const valid = runCli(["pack", "validate", STARTER_PACK, "--json"], io);
    expect(valid).toBe(0);
    const tgzPath = path.join(ws, "starter.tgz");
    const bundled = runCli(["pack", "bundle", STARTER_PACK, "--out", tgzPath, "--json"], io);
    expect(bundled).toBe(0);
    expect(fs.existsSync(tgzPath)).toBe(true);
    expect(err).toEqual([]);
  });
});

describe("Security regressions for pack inputs, archives, and filesystem", () => {
  it("validates literal Git sources, portable paths and installed package names", () => {
    for (const source of [
      "git+-oProxyCommand=id",
      "git+ext::sh -c id",
      "git+http://example.invalid/pack.git",
      "git+https://example.invalid/pack.git#-bad",
      "git+https://example.invalid/pack.git#bad..ref",
      "npm:../outside",
    ]) {
      expect(() => parseSourceUri({ source }), source).toThrow(WfError);
    }
    for (const invalid of [
      "C:/unsafe.md",
      "C:unsafe.md",
      "nested\\..\\safe.md",
      "name:stream",
      "NUL.txt",
    ]) {
      expect(() => assertSafeRelativePath(invalid), invalid).toThrow(WfError);
    }
    expect(
      parseSourceUri({ source: "git+ssh://git@example.invalid/team/pack#refs/tags/v1.0.0" }).ref,
    ).toBe("refs/tags/v1.0.0");
    expect(parseSourceUri({ source: `file:${pathToFileURL(STARTER_PACK).href}` }).target).toBe(
      STARTER_PACK,
    );
  });

  it("accepts one Git revision and rejects duplicate declarations before fetching", () => {
    const source = "git+https://example.invalid/pack.git";
    expect(parseSourceUri({ source, ref: "v1" }).ref).toBe("v1");
    expect(parseSourceUri({ source: `${source}#v1` }).ref).toBe("v1");
    expect(parseSourceUri({ source }).ref).toBeUndefined();
    for (const ref of ["v1", "v2"]) {
      expect(() => parseSourceUri({ source: `${source}#v1`, ref })).toThrow(
        expect.objectContaining({ code: "ERR_GIT_REF", exitCode: 2 }),
      );
    }
    const project = mkTmp("duplicate-git-ref");
    expect(() => initProject(project, { packSource: `${source}#v1`, packRef: "v2" })).toThrow(
      expect.objectContaining({ code: "ERR_GIT_REF", exitCode: 2 }),
    );
    expect(fs.readdirSync(project)).toEqual([]);
  });

  it("resolves the same Git source concurrently and refuses tampered cached archives", async () => {
    const workspace = mkTmp("git-cache");
    const gitPack = path.join(workspace, "企业 Pack");
    const cacheDir = path.join(workspace, "cache");
    initPack(gitPack, { name: "immutable" });
    gitFixture(gitPack);
    const built = pathToFileURL(path.join(REPO_ROOT, "dist/index.js")).href;
    const source = `git+${pathToFileURL(gitPack).href}#v1.0.0`;
    const script = `import { resolvePack } from ${JSON.stringify(built)};
      const [source, baseDir, cacheDir] = process.argv.slice(1);
      const result = resolvePack({source}, {baseDir, cacheDir});
      process.stdout.write(result.digest);`;
    const run = promisify(execFile);
    const results = await Promise.all(
      [0, 1].map(() =>
        run(process.execPath, ["--input-type=module", "-e", script, source, workspace, cacheDir]),
      ),
    );
    expect(results[0]?.stdout).toMatch(/^[a-f0-9]{64}$/);
    expect(results[1]?.stdout).toBe(results[0]?.stdout);

    const cached = fs.readdirSync(cacheDir).find((file) => file.endsWith(".tgz"));
    expect(cached).toBeDefined();
    fs.writeFileSync(path.join(cacheDir, cached ?? ""), "tampered");
    expect(() => resolvePack({ source }, { baseDir: workspace, cacheDir })).toThrow(
      expect.objectContaining({ code: "ERR_CACHE_INTEGRITY" }),
    );
  });

  it("confines local extends in offline packs and honors verified digests", () => {
    const workspace = mkTmp("offline-scope");
    const cacheDir = path.join(workspace, "cache");
    const external = path.join(workspace, "host-pack");
    const child = path.join(workspace, "child-pack");
    initPack(external, { name: "host-pack" });
    initPack(child, { name: "child-pack", extendsSource: `file:${external}` });
    const archive = createDeterministicTarGz([
      { path: "pack/pack.yaml", data: fs.readFileSync(path.join(child, "pack.yaml")) },
    ]);
    const tgz = path.join(workspace, "escape.tgz");
    fs.writeFileSync(tgz, archive);
    expect(() =>
      resolvePack(
        { source: `tgz:${tgz}`, sha256: sha256Hex(archive) },
        { baseDir: workspace, cacheDir },
      ),
    ).toThrow(expect.objectContaining({ code: "ERR_SOURCE_ESCAPE" }));
  });

  it("validates tar checksums, octal sizes, link/device types, PAX paths, and expansion bounds", () => {
    const workspace = mkTmp("tar-security");
    const good = createDeterministicTarGz([{ path: "a/file.txt", data: Buffer.from("ok") }]);
    const raw = zlib.gunzipSync(good);
    raw[150] = raw[150] === 0x30 ? 0x31 : 0x30;
    expect(() => extractTarGzSafe(zlib.gzipSync(raw), path.join(workspace, "bad-sum"))).toThrow(
      /checksum/,
    );

    const paxName = `${"d/".repeat(60)}long.txt`;
    const paxArchive = createDeterministicTarGz([{ path: paxName, data: Buffer.from("pax") }]);
    const paxOut = path.join(workspace, "pax");
    extractTarGzSafe(paxArchive, paxOut);
    expect(fs.readFileSync(path.join(paxOut, paxName), "utf8")).toBe("pax");

    const hugeHeader = Buffer.alloc(512, 0);
    hugeHeader.write("huge.bin", 0, 100, "utf8");
    hugeHeader.write("0000644\0", 100, 8, "ascii");
    hugeHeader.write("0000000\0", 108, 8, "ascii");
    hugeHeader.write("0000000\0", 116, 8, "ascii");
    hugeHeader.write(
      `${(MAX_ARCHIVE_FILE_BYTES + 1).toString(8).padStart(11, "0")}\0`,
      124,
      12,
      "ascii",
    );
    hugeHeader.write("00000000000\0", 136, 12, "ascii");
    hugeHeader[156] = 0x30;
    hugeHeader.write("ustar", 257, 5, "ascii");
    rewriteTarChecksum(hugeHeader);
    expect(() =>
      extractTarGzSafe(
        zlib.gzipSync(Buffer.concat([hugeHeader, Buffer.alloc(1024, 0)])),
        path.join(workspace, "huge"),
      ),
    ).toThrow(/exceeds/);
  });

  it("rejects dangling symlinks, preserves active locks, handles mixed-EOL managed blocks, and rolls back swap failures", () => {
    const workspace = mkTmp("fs-safety");
    const dangling = path.join(workspace, "dangling");
    fs.symlinkSync(path.join(workspace, "missing"), dangling);
    expect(() => ensureDirSafe(workspace, dangling)).toThrow(WfError);
    expect(() => readBufferSafe(workspace, dangling)).toThrow(WfError);

    const lockFile = path.join(workspace, ".active.lock");
    withFileLock(lockFile, () => {
      expect(fs.existsSync(lockFile)).toBe(true);
    });
    expect(fs.existsSync(lockFile)).toBe(false);

    const mixed = path.join(workspace, "MIXED.md");
    fs.writeFileSync(mixed, "line1\r\nline2\n");
    upsertManagedBlock(workspace, mixed, AGENTS_BLOCK_START, AGENTS_BLOCK_END, "body", {
      position: "top",
    });
    const afterUpsert = fs.readFileSync(mixed, "utf8");
    expect(afterUpsert).toContain(AGENTS_BLOCK_START);
    expect(afterUpsert).toContain("line1\r\nline2\n");
    removeManagedBlock(workspace, mixed, AGENTS_BLOCK_START, AGENTS_BLOCK_END);
    expect(fs.readFileSync(mixed, "utf8")).not.toContain(AGENTS_BLOCK_START);

    // Atomic rollback preserves unmanaged .ai-workflow and concurrent edits
    const project = mkTmp("rollback-safety");
    fs.mkdirSync(path.join(project, ".ai-workflow"), { recursive: true });
    fs.writeFileSync(path.join(project, ".ai-workflow/README.md"), "unmanaged notes");
    expect(() => initProject(project, { packSource: `file:${STARTER_PACK}` })).toThrow(
      expect.objectContaining({ code: "ERR_UNMANAGED_WORKFLOW_DIR" }),
    );
    expect(fs.readFileSync(path.join(project, ".ai-workflow/README.md"), "utf8")).toBe(
      "unmanaged notes",
    );
    fs.rmSync(path.join(project, ".ai-workflow"), { recursive: true });
    initProject(project, { packSource: `file:${STARTER_PACK}` });
    const before = fs.readFileSync(path.join(project, ".ai-workflow/.lock.json"));
    const packCopy = mkTmp("pack-copy");
    initPack(packCopy, { name: "copy-pack" });
    fs.appendFileSync(path.join(packCopy, "pack.yaml"), "entry: {file: entry.md}\n");
    fs.writeFileSync(path.join(packCopy, "entry.md"), "> Original workflow entry\n");
    initProject(project, { packSource: `file:${packCopy}`, force: true });
    const lockBefore = fs.readFileSync(path.join(project, ".ai-workflow/.lock.json"));
    fs.writeFileSync(path.join(packCopy, "entry.md"), "> Updated workflow entry v0.2.0\n");
    const rename = fs.renameSync;
    const mock = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (path.basename(String(from)) === "projection") {
        fs.appendFileSync(path.join(project, "AGENTS.md"), "\nconcurrent user notes\n");
        throw new Error("fixture failure");
      }
      rename(from, to);
    });
    try {
      expect(() => syncProject(project)).toThrow(
        expect.objectContaining({ code: "ERR_ROLLBACK_FAILED" }),
      );
    } finally {
      mock.mockRestore();
    }
    expect(fs.readFileSync(path.join(project, "AGENTS.md"), "utf8")).toContain(
      "concurrent user notes",
    );
    expect(fs.readFileSync(path.join(project, ".ai-workflow/.lock.json"))).toEqual(lockBefore);
    expect(before.length).toBeGreaterThan(0);
  });
});

describe("Micro-kernel integrity regressions", () => {
  it("applies exact replacement then append, rejects invalid UTF-8, path aliases, and reserved config.yaml overrides", () => {
    const project = mkTmp("overlay-semantics");
    initProject(project, { packSource: `file:${STARTER_PACK}` });
    fs.mkdirSync(path.join(project, ".ai-overrides"), { recursive: true });
    fs.writeFileSync(path.join(project, ".ai-overrides/constitution.md"), "# Replaced\n");
    fs.writeFileSync(path.join(project, ".ai-overrides/constitution.append.md"), "## Appended\n");
    syncProject(project);
    expect(fs.readFileSync(path.join(project, ".ai-workflow/constitution.md"), "utf8")).toBe(
      "# Replaced\n\n## Appended\n",
    );

    // Reject reserved config.yaml in overlays
    fs.writeFileSync(path.join(project, ".ai-overrides/config.yaml"), "bad: true\n");
    expect(() => syncProject(project)).toThrow(
      expect.objectContaining({ code: "ERR_RESERVED_FILE" }),
    );
    fs.unlinkSync(path.join(project, ".ai-overrides/config.yaml"));

    // Reject invalid UTF-8 in append
    fs.writeFileSync(
      path.join(project, ".ai-overrides/constitution.append.md"),
      Buffer.from([0xff, 0xfe]),
    );
    expect(() => syncProject(project)).toThrow(
      expect.objectContaining({ code: "ERR_TEMPLATE_ENCODING" }),
    );
    fs.unlinkSync(path.join(project, ".ai-overrides/constitution.append.md"));

    // Reject portable path case/NFC collision
    const entries = new Map<string, { relative: string; directory: boolean }>();
    registerPortableFile(entries, "docs/Cafe\u0301.md");
    expect(() => registerPortableFile(entries, "docs/Caf\u00e9.md")).toThrow(
      expect.objectContaining({ code: "ERR_PATH_COLLISION" }),
    );
  });

  it("detects additional hidden files, empty directories, modified config.yaml, and modified managed blocks in doctor", () => {
    const project = mkTmp("doctor-strict");
    initProject(project, { packSource: `file:${STARTER_PACK}` });
    expect(doctorProject(project).ok).toBe(true);

    // Hidden file inside .ai-workflow
    const hidden = path.join(project, ".ai-workflow/.hidden");
    fs.writeFileSync(hidden, "x");
    expect(doctorProject(project).diagnostics).toContainEqual(
      expect.objectContaining({ code: "PACK_DRIFT" }),
    );
    fs.unlinkSync(hidden);

    // Empty dir inside .ai-workflow
    const emptyDir = path.join(project, ".ai-workflow/empty-dir");
    fs.mkdirSync(emptyDir);
    expect(doctorProject(project).diagnostics).toContainEqual(
      expect.objectContaining({ code: "PACK_DRIFT" }),
    );
    fs.rmdirSync(emptyDir);

    // Modified config.yaml
    const cfgOut = path.join(project, ".ai-workflow/config.yaml");
    fs.appendFileSync(cfgOut, "# tampered\n");
    expect(doctorProject(project).diagnostics).toContainEqual(
      expect.objectContaining({ code: "PACK_DRIFT" }),
    );
    syncProject(project);
    expect(doctorProject(project).ok).toBe(true);

    // Modified AGENTS.md managed block
    const agents = path.join(project, "AGENTS.md");
    fs.writeFileSync(
      agents,
      fs.readFileSync(agents, "utf8").replace("docs/archive/", "docs/mutated/"),
    );
    expect(doctorProject(project).diagnostics).toContainEqual(
      expect.objectContaining({ code: "AGENTS_MD_UNMANAGED" }),
    );
    syncProject(project);

    // Modified .gitignore managed block
    const ignore = path.join(project, ".gitignore");
    fs.writeFileSync(ignore, fs.readFileSync(ignore, "utf8").replace(".ai-workflow/\n", ""));
    expect(doctorProject(project).diagnostics).toContainEqual(
      expect.objectContaining({ code: "GITIGNORE_INCOMPLETE" }),
    );
  });

  it("preflights scaffold control paths after .tmpl stripping before making edits", () => {
    for (const badPath of [
      "agents.MD.tmpl",
      "AGENTS.md/nested.md",
      ".GITIGNORE",
      ".AI-PROJECT.YAML",
      ".AI-OVERRIDES.local/template.md",
      ".AI-WORKFLOW/README.md",
      ".GIT/config",
    ]) {
      const ws = mkTmp("scaffold-preflight");
      const pack = path.join(ws, "pack");
      initPack(pack, { name: "bad-scaffold" });
      fs.appendFileSync(path.join(pack, "pack.yaml"), "scaffold_dir: scaffold\n");
      const target = path.join(pack, "scaffold", badPath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "bad");
      const project = path.join(ws, "proj");
      expect(() => initProject(project, { packSource: `file:${pack}` }), badPath).toThrow(
        expect.objectContaining({ code: "ERR_SCAFFOLD_CONTROL_FILE" }),
      );
      expect(fs.existsSync(path.join(project, ".ai-project.yaml"))).toBe(false);
    }
  });

  it("renders YAML scalar values and copies binary generator assets byte-for-byte", () => {
    const ws = mkTmp("gen-yaml-binary");
    const pack = path.join(ws, "pack");
    initPack(pack, { name: "gen-pack" });
    fs.appendFileSync(
      path.join(pack, "pack.yaml"),
      "generators:\n  task:\n    output_dir: out\n    templates_dir: templates/task\n    default_vars: { FLAG: false, COUNT: 3 }\n",
    );
    fs.mkdirSync(path.join(pack, "content", "templates", "task"), { recursive: true });
    fs.writeFileSync(
      path.join(pack, "content", "templates", "task", "meta.yaml"),
      'id: {{ID}}\ntask_id: {{TASK_ID}}\nflag: {{FLAG}}\ncount: {{COUNT}}\ntitle: "prefix {{TITLE}}"\ntask_title: {{TASK_TITLE}}\n',
    );
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00]);
    fs.writeFileSync(path.join(pack, "content", "templates", "task", "logo.png"), pngBytes);

    const project = path.join(ws, "app");
    initProject(project, { packSource: `file:${pack}` });
    for (const key of ["id", "TASK_ID", "title", "TASK_TITLE", "DATE", "GENERATOR"]) {
      expect(() => createTask(project, "t-1", { vars: { [key]: "override" } })).toThrow(
        expect.objectContaining({ code: "ERR_INVALID_VAR", exitCode: 2 }),
      );
    }
    expect(fs.existsSync(path.join(project, "out/t-1"))).toBe(false);
    const res = generateFromTemplate(project, "task", "t-1", {
      title: 'quoted: "value"',
      vars: { flag: "true" },
    });
    const parsed = parseYamlStrict(
      fs.readFileSync(path.join(res.output_dir, "meta.yaml"), "utf8"),
      "meta.yaml",
    );
    expect(parsed).toEqual({
      id: "t-1",
      task_id: "t-1",
      flag: true,
      count: 3,
      title: 'prefix quoted: "value"',
      task_title: 'quoted: "value"',
    });
    expect(fs.readFileSync(path.join(res.output_dir, "logo.png")).equals(pngBytes)).toBe(true);
  });

  it("requires a synced projection before generation and refreshes only through sync", () => {
    const root = mkTmp("generator-snapshot");
    const pack = path.join(root, "pack");
    const project = path.join(root, "project");
    fs.cpSync(STARTER_PACK, pack, { recursive: true });
    initProject(project, { packSource: `file:${pack}` });
    const file = "templates/task/01-plan.md";
    const template = path.join(pack, "content", file);
    const projection = path.join(project, ".ai-workflow");
    const lockPath = path.join(projection, ".lock.json");
    const overlay = path.join(project, ".ai-overrides.local", "templates/task/01-plan.append.md");
    const out = path.join(project, "docs/wip/synced");
    fs.mkdirSync(path.dirname(overlay), { recursive: true });
    const changes = [
      () => fs.appendFileSync(template, "\nUpdated Pack template.\n"),
      () => fs.writeFileSync(overlay, "Personal overlay.\n"),
      () =>
        fs.writeFileSync(path.join(project, ".ai-project.local.yaml"), "config: {tone: local}\n"),
      () => fs.appendFileSync(path.join(projection, file), "\nTampered projection.\n"),
    ];
    for (const change of changes) {
      const lock = fs.readFileSync(lockPath);
      change();
      expect(() => createTask(project, "synced")).toThrow(
        expect.objectContaining({
          code: "ERR_SYNC_REQUIRED",
          message: expect.stringContaining("wf sync"),
        }),
      );
      expect(fs.readFileSync(lockPath)).toEqual(lock);
      expect(fs.existsSync(out)).toBe(false);
      syncProject(project);
    }

    fs.unlinkSync(lockPath);
    expect(() => createTask(project, "synced")).toThrow(
      expect.objectContaining({ code: "ERR_UNMANAGED_WORKFLOW_DIR" }),
    );
    expect(fs.existsSync(out)).toBe(false);
    fs.renameSync(projection, path.join(root, "unmanaged-projection"));
    expect(() => createTask(project, "synced")).toThrow(
      expect.objectContaining({ code: "ERR_SYNC_REQUIRED" }),
    );
    syncProject(project);
    const task = createTask(project, "synced");
    const output = fs.readFileSync(path.join(task.output_dir, "01-plan.md"), "utf8");
    expect(output).toContain("Updated Pack template.");
    expect(output).toContain("Personal overlay.");
    expect(output).not.toContain("Tampered projection.");
  });

  it("reports pending cleanup without reversing a successfully published init", () => {
    const project = mkTmp("published-init");
    const pack2 = mkTmp("pack2");
    initPack(pack2, { name: "pack-two" });
    initProject(project, { packSource: `file:${STARTER_PACK}` });
    const rm = fs.rmSync;
    const cleanup = vi.spyOn(fs, "rmSync").mockImplementation((file, options) => {
      if (path.basename(String(file)).startsWith(".ai-workflow.__txn-")) {
        throw new Error("fixture cleanup failure");
      }
      rm(file, options);
    });
    try {
      const result = initProject(project, { packSource: `file:${pack2}`, force: true });
      expect(result.sync.cleanup_pending).toMatch(/\.ai-workflow\.__txn-/);
      expect(fs.existsSync(result.sync.cleanup_pending ?? "")).toBe(true);
    } finally {
      cleanup.mockRestore();
    }
    expect(doctorProject(project)).toMatchObject({ ok: true, pack_name: "pack-two" });
  });

  it("resolves a monorepo Git pack via --subdir with slash tag, lockfile verification, and safety guards", () => {
    const ws = mkTmp("git-monorepo-subdir");
    const monoRepo = path.join(ws, "ai-workflow-pack");
    const cacheDir = path.join(ws, "cache");
    const swPack = path.join(monoRepo, "packs", "software-dev");
    const writingPack = path.join(monoRepo, "packs", "writing");
    initPack(swPack, { name: "mono-software-dev" });
    initPack(writingPack, { name: "mono-writing" });
    fs.writeFileSync(path.join(monoRepo, "README.md"), "# Private Pack Monorepo\n");
    fs.symlinkSync("software-dev", path.join(monoRepo, "packs", "link-pack"));

    gitFixture(monoRepo);
    execFileSync("git", ["tag", "software-dev/v2.0.0"], { cwd: monoRepo });

    const projectDir = path.join(ws, "demo-app");
    const out: string[] = [];
    const err: string[] = [];
    const code = runCli(
      [
        "init",
        projectDir,
        "--pack",
        `git+file://${monoRepo}`,
        "--ref",
        "software-dev/v2.0.0",
        "--subdir",
        "packs/software-dev/",
        "--cache-dir",
        cacheDir,
      ],
      { stdout: (l) => out.push(l), stderr: (l) => err.push(l), cwd: ws },
    );
    expect(err).toEqual([]);
    expect(code).toBe(0);

    const cfgText = fs.readFileSync(path.join(projectDir, ".ai-project.yaml"), "utf8");
    expect(cfgText).toContain("subdir: packs/software-dev");
    const lock = JSON.parse(
      fs.readFileSync(path.join(projectDir, ".ai-workflow", ".lock.json"), "utf8"),
    );
    expect(lock.pack_name).toBe("mono-software-dev");
    expect(lock.sources[0]).toMatchObject({
      protocol: "git",
      ref: "software-dev/v2.0.0",
      subdir: "packs/software-dev",
    });
    expect(doctorProject(projectDir, { cacheDir })).toMatchObject({
      ok: true,
      pack_name: "mono-software-dev",
    });

    // Switching subdir in .ai-project.yaml triggers PACK_DRIFT until synced
    fs.writeFileSync(
      path.join(projectDir, ".ai-project.yaml"),
      cfgText.replace("subdir: packs/software-dev", "subdir: packs/writing"),
    );
    const drifted = doctorProject(projectDir, { cacheDir });
    expect(drifted.ok).toBe(false);
    expect(drifted.diagnostics.some((d) => d.code === "PACK_DRIFT")).toBe(true);
    expect(syncProject(projectDir, { cacheDir }).pack_name).toBe("mono-writing");
    expect(doctorProject(projectDir, { cacheDir })).toMatchObject({
      ok: true,
      pack_name: "mono-writing",
    });

    // Security & boundary checks for subdir
    expect(() =>
      resolvePack({ source: `file:${swPack}`, subdir: "packs/software-dev" }, { baseDir: ws }),
    ).toThrow(expect.objectContaining({ code: "ERR_SOURCE_PROTOCOL" }));

    for (const badSubdir of [
      "",
      "/",
      "../packs",
      "packs/../../etc",
      ".git",
      "packs/.hidden",
      "packs\\software-dev",
      "packs//software-dev",
    ]) {
      expect(() =>
        resolvePack(
          { source: `git+file://${monoRepo}`, ref: "software-dev/v2.0.0", subdir: badSubdir },
          { baseDir: ws, cacheDir },
        ),
      ).toThrow();
    }

    for (const badTarget of ["packs/does-not-exist", "README.md", "packs/link-pack"]) {
      expect(() =>
        resolvePack(
          { source: `git+file://${monoRepo}`, ref: "software-dev/v2.0.0", subdir: badTarget },
          { baseDir: ws, cacheDir },
        ),
      ).toThrow(expect.objectContaining({ code: "ERR_PACK_NOT_FOUND" }));
    }
  });
});

describe("Alpha.2 privacy, source and configuration boundaries", () => {
  it("keeps private control paths ignored after Pack and project rules", () => {
    const root = mkTmp("ignore-precedence");
    const pack = path.join(root, "pack");
    const project = path.join(root, "project");
    initPack(pack, { name: "ignore-rules" });
    fs.appendFileSync(
      path.join(pack, "pack.yaml"),
      'gitignore: ["!/.ai-project.local.yaml", "*.log", "!keep.log", "*.log"]\n',
    );
    initProject(project, { packSource: `file:${pack}` });
    execFileSync("git", ["init", "-q"], { cwd: project });
    const checkIgnore = (file: string) =>
      execFileSync("git", ["check-ignore", "--no-index", "--", file], {
        cwd: project,
        encoding: "utf8",
      }).trim();
    expect(checkIgnore(".ai-project.local.yaml")).toBe(".ai-project.local.yaml");
    expect(checkIgnore(".ai-overrides.local/README.md")).toBe(".ai-overrides.local/README.md");
    expect(checkIgnore("keep.log")).toBe("keep.log");

    const ignoreFile = path.join(project, ".gitignore");
    const userRules = "!/.ai-project.local.yaml\r\ncustom.tmp\r\n";
    fs.appendFileSync(ignoreFile, userRules);
    expect(doctorProject(project).diagnostics).toContainEqual(
      expect.objectContaining({ code: "GITIGNORE_INCOMPLETE" }),
    );
    syncProject(project);
    expect(fs.readFileSync(ignoreFile, "utf8")).toContain(userRules);
    expect(checkIgnore(".ai-project.local.yaml")).toBe(".ai-project.local.yaml");
    expect(checkIgnore("custom.tmp")).toBe("custom.tmp");
    expect(doctorProject(project).ok).toBe(true);
  });

  it("uses one Pack for shared files and generators with personal settings and overlays", () => {
    const root = mkTmp("shared-pack");
    const pack = path.join(root, "pack");
    const project = path.join(root, "project");
    initPack(pack, { name: "team" });
    fs.appendFileSync(
      path.join(pack, "pack.yaml"),
      "entry: Team entry\ngitignore: [team.cache]\nconfig: {shared: true}\ngenerators:\n  task:\n    output_dir: tasks\n    templates_dir: templates/task\n",
    );
    const templates = path.join(pack, "content", "templates", "task");
    fs.mkdirSync(templates, { recursive: true });
    fs.writeFileSync(path.join(templates, "guide.md"), "# {{TITLE}}\n");
    fs.mkdirSync(project);
    const localConfig = path.join(project, ".ai-project.local.yaml");
    fs.writeFileSync(localConfig, "config: {tone: personal, pack: custom-data}\n");
    const personalTemplates = path.join(project, ".ai-overrides.local", "templates", "task");
    fs.mkdirSync(personalTemplates, { recursive: true });
    fs.writeFileSync(path.join(personalTemplates, "guide.append.md"), "Private notes\n");
    const result = initProject(project, { packSource: `file:${pack}`, config: { tone: "team" } });
    expect(result.sync.pack_name).toBe("team");
    const agents = path.join(project, "AGENTS.md");
    const ignore = path.join(project, ".gitignore");
    expect(fs.readFileSync(agents, "utf8")).toContain("Team entry");
    expect(fs.readFileSync(ignore, "utf8")).toContain("team.cache");
    const task = createTask(project, "sample", { title: "Shared template" });
    expect(fs.readFileSync(path.join(task.output_dir, "guide.md"), "utf8")).toBe(
      "# Shared template\n\nPrivate notes\n",
    );
    const settings = path.join(project, ".ai-workflow/config.yaml");
    expect(parseYamlStrict(fs.readFileSync(settings, "utf8"), "fixture")).toEqual({
      shared: true,
      tone: "personal",
      pack: "custom-data",
    });
    expect(doctorProject(project).ok).toBe(true);
    if (process.platform !== "win32") {
      const projection = path.dirname(settings);
      expect(fs.statSync(projection).mode & 0o077).toBe(0);
      fs.chmodSync(projection, 0o755);
      expect(doctorProject(project).diagnostics).toContainEqual(
        expect.objectContaining({ code: "PROJECTION_PERMISSIONS" }),
      );
      syncProject(project);
      expect(fs.statSync(projection).mode & 0o077).toBe(0);
    }

    const agentsBefore = fs.readFileSync(agents);
    const ignoreBefore = fs.readFileSync(ignore);
    fs.unlinkSync(localConfig);
    syncProject(project);
    expect(fs.readFileSync(agents)).toEqual(agentsBefore);
    expect(fs.readFileSync(ignore)).toEqual(ignoreBefore);
    expect(parseYamlStrict(fs.readFileSync(settings, "utf8"), "fixture")).toEqual({
      shared: true,
      tone: "team",
    });
  });

  it("ignores a personal Pack source during initialization, sync, and generation", () => {
    const root = mkTmp("local-pack-override");
    const alternate = path.join(root, "alternate");
    initPack(alternate, { name: "alternate" });
    const alternateSource = JSON.stringify(`file:${alternate}`);
    const packSource = `file:${STARTER_PACK}`;
    const project = path.join(root, "project");
    fs.mkdirSync(project);
    const local = path.join(project, ".ai-project.local.yaml");
    fs.writeFileSync(local, `pack: {source: ${alternateSource}}\nconfig: {tone: personal}\n`);
    expect(initProject(project, { packSource }).sync.pack_name).toBe("starter");
    const lock = path.join(project, ".ai-workflow/.lock.json");
    const lockBefore = fs.readFileSync(lock);
    for (const source of [alternateSource, "{source: false, ref: 1}", "null"]) {
      const yaml = `pack: ${source}\nconfig: {tone: personal}\n`;
      fs.writeFileSync(local, yaml);
      expect(syncProject(project).pack_name).toBe("starter");
      expect(doctorProject(project)).toMatchObject({ ok: true, pack_name: "starter" });
      expect(fs.readFileSync(local, "utf8")).toBe(yaml);
    }
    expect(fs.readFileSync(lock)).toEqual(lockBefore);
    fs.writeFileSync(local, `pack: ${alternateSource}\nconfig: {tone: personal}\n`);
    const task = createTask(project, "sample");
    expect(task.created_files).toContain("docs/wip/sample/00-state.yaml");
    const settingsPath = path.join(project, ".ai-workflow/config.yaml");
    expect(parseYamlStrict(fs.readFileSync(settingsPath, "utf8"), settingsPath)).toMatchObject({
      tone: "personal",
    });

    fs.writeFileSync(path.join(project, ".ai-project.yaml"), "schema_version: 2\n");
    expect(() => syncProject(project)).toThrow(expect.objectContaining({ code: "ERR_SCHEMA" }));
  });

  it("takes workflow enablement only from the project config", () => {
    const project = mkTmp("project-workflow-enabled");
    const packSource = `file:${STARTER_PACK}`;
    const local = path.join(project, ".ai-project.local.yaml");
    fs.writeFileSync(local, "workflow_enabled: false\nconfig: {tone: personal}\n");
    expect(initProject(project, { packSource }).sync.pack_name).toBe("starter");

    const config = path.join(project, ".ai-project.yaml");
    const original = fs.readFileSync(config, "utf8");
    fs.writeFileSync(config, original.replace("workflow_enabled: true\n", ""));
    expect(syncProject(project).pack_name).toBe("starter");
    expect(createTask(project, "enabled").generator).toBe("task");

    fs.writeFileSync(config, original.replace("workflow_enabled: true", "workflow_enabled: false"));
    fs.writeFileSync(local, "workflow_enabled: true\n");
    const disabled = expect.objectContaining({ code: "ERR_WORKFLOW_DISABLED" });
    expect(() => initProject(project, { packSource })).toThrow(disabled);
    expect(() => syncProject(project)).toThrow(disabled);
    expect(() => createTask(project, "disabled")).toThrow(disabled);
    expect(doctorProject(project)).toMatchObject({
      ok: true,
      diagnostics: [{ code: "WORKFLOW_DISABLED" }],
    });
    expect(fs.existsSync(path.join(project, "docs/wip/disabled"))).toBe(false);
  });

  it("rejects ignored reserved content and metadata sources consistently", () => {
    const root = mkTmp("pack-metadata");
    const pack = path.join(root, "pack");
    initPack(pack, { name: "metadata-boundary" });
    const reserved = path.join(pack, "content", ".LOCK.JSON");
    fs.mkdirSync(reserved, { recursive: true });
    expect(validatePack(pack).diagnostics).toContainEqual(
      expect.objectContaining({ code: "ERR_RESERVED_FILE" }),
    );
    fs.rmdirSync(reserved);

    const manifest = path.join(pack, "pack.yaml");
    fs.appendFileSync(manifest, "\nscaffold_dir: .git\n");
    expect(validatePack(pack).diagnostics).toContainEqual(
      expect.objectContaining({ code: "ERR_SCHEMA" }),
    );
    expect(() => initProject(path.join(root, "project"), { packSource: `file:${pack}` })).toThrow(
      expect.objectContaining({ code: "ERR_SCHEMA" }),
    );
  });

  it("bundles declared assets only and remains deterministic when output lives inside the Pack root", () => {
    const root = mkTmp("declared-assets");
    const pack = path.join(root, "pack");
    initPack(pack, { name: "declared-assets" });
    fs.appendFileSync(
      path.join(pack, "pack.yaml"),
      "entry: {file: entry.md}\ngitignore: {file: ignores.txt}\nscaffold_dir: scaffold\n",
    );
    fs.writeFileSync(path.join(pack, "entry.md"), "Pack entry\n");
    fs.mkdirSync(path.join(pack, "content"));
    fs.writeFileSync(path.join(pack, "content", "README.md"), "Pack guide\n");
    fs.writeFileSync(path.join(pack, "ignores.txt"), "*.scratch\n");
    fs.mkdirSync(path.join(pack, "scaffold"));
    fs.writeFileSync(path.join(pack, "scaffold", "guide.md"), "Scaffold guide\n");
    fs.writeFileSync(path.join(pack, "local-notes.txt"), "Unrelated draft\n");
    const outFile = path.join(pack, "release.tgz");
    const first = bundlePack(pack, { outFile });
    const second = bundlePack(pack, { outFile });
    expect(first.sha256).toBe(second.sha256);

    const cacheDir = path.join(root, "cache");
    const resolved = resolvePack(
      { source: `tgz:${outFile}`, sha256: first.sha256 },
      { baseDir: root, cacheDir },
    );
    expect(resolved.files.has("content/README.md")).toBe(true);
    expect(resolved.files.has("entry.md")).toBe(true);
    expect(resolved.files.has("ignores.txt")).toBe(true);
    expect(resolved.files.has("scaffold/guide.md")).toBe(true);
    expect(resolved.files.has("local-notes.txt")).toBe(false);
    expect(resolved.files.has("release.tgz")).toBe(false);
    const project = path.join(root, "project");
    initProject(project, { packSource: `tgz:${outFile}`, packSha256: first.sha256, cacheDir });
    expect(doctorProject(project, { cacheDir }).ok).toBe(true);
  });

  it("treats a bracket in a Git subdirectory name literally", () => {
    const root = mkTmp("literal-subdir");
    const repository = path.join(root, "git");
    initPack(path.join(repository, "packs", "pack[ab]"), { name: "selected" });
    initPack(path.join(repository, "packs", "packa"), { name: "neighbor" });
    gitFixture(repository);
    const cacheDir = path.join(root, "cache");
    const pack = resolvePack(
      { source: `git+${pathToFileURL(repository).href}`, subdir: "packs/pack[ab]" },
      { baseDir: root, cacheDir },
    );
    expect(pack.manifest.name).toBe("selected");
    const archiveName = fs.readdirSync(cacheDir).find((file) => file.endsWith(".tgz"));
    expect(archiveName).toBeDefined();
    const files = extractTarGzSafe(
      fs.readFileSync(path.join(cacheDir, archiveName ?? "")),
      path.join(root, "extracted"),
    );
    expect(files.length).toBeGreaterThan(0);
    expect(files.every((file) => file.startsWith("packs/pack[ab]/"))).toBe(true);
  });

  it("rejects missing declared templates before initial setup or task writes", () => {
    const root = mkTmp("generator-reference");
    const pack = path.join(root, "pack");
    const project = path.join(root, "project");
    initPack(pack, { name: "missing-template" });
    fs.appendFileSync(
      path.join(pack, "pack.yaml"),
      "generators:\n  task:\n    output_dir: docs/wip\n    templates_dir: templates/task\n",
    );
    const templates = path.join(pack, "content", "templates", "task");
    expect(() => initProject(project, { packSource: `file:${pack}` })).toThrow(
      expect.objectContaining({ code: "PACK_MISSING_DIR" }),
    );
    expect(fs.readdirSync(project)).toEqual([]);

    fs.mkdirSync(templates, { recursive: true });
    fs.writeFileSync(path.join(templates, "01-brief.md"), "# {{TITLE}}\n");
    initProject(project, { packSource: `file:${pack}` });
    fs.rmSync(templates, { recursive: true });
    expect(() => createTask(project, "missing")).toThrow(
      expect.objectContaining({ code: "PACK_MISSING_DIR" }),
    );
    expect(fs.existsSync(path.join(project, "docs/wip/missing"))).toBe(false);
    expect(doctorProject(project).ok).toBe(false);
  });

  it("rejects YAML keys that could silently coerce into a duplicate object key", () => {
    expect(() => parseYamlStrict('config: {true: 1, "true": 2}', "fixture")).toThrow(
      expect.objectContaining({ code: "ERR_YAML_PARSE" }),
    );
    expect(() => parseYamlStrict('config: {1: 1, "1": 2}', "fixture")).toThrow(
      expect.objectContaining({ code: "ERR_YAML_PARSE" }),
    );
    expect(parseYamlStrict('config: {"1": 1, "true": 2}', "fixture")).toEqual({
      config: { 1: 1, true: 2 },
    });
  });

  it("preserves a foreign projection directory containing an unrelated .lock.json", () => {
    const root = mkTmp("foreign-lock");
    const projection = path.join(root, ".ai-workflow");
    fs.mkdirSync(projection);
    fs.writeFileSync(path.join(projection, ".lock.json"), '{"version":1}\n');
    fs.writeFileSync(path.join(projection, "notes.md"), "keep these notes\n");
    expect(() => initProject(root, { packSource: `file:${STARTER_PACK}` })).toThrow(
      expect.objectContaining({ code: "ERR_UNMANAGED_WORKFLOW_DIR" }),
    );
    expect(fs.readFileSync(path.join(projection, "notes.md"), "utf8")).toBe("keep these notes\n");
    expect(fs.existsSync(path.join(root, ".ai-project.yaml"))).toBe(false);
  });
  it("rejects legacy alpha.1 declarations instead of silently dropping them", () => {
    const root = mkTmp("legacy-schema");
    const pack = path.join(root, "pack");
    const project = path.join(root, "project");
    initPack(pack, { name: "legacy-schema" });
    const packConfig = path.join(pack, "pack.yaml");
    const manifest = fs.readFileSync(packConfig, "utf8");
    fs.writeFileSync(packConfig, `${manifest}workspace: {dir: docs/wip}\n`);
    expect(validatePack(pack).diagnostics).toContainEqual(
      expect.objectContaining({ code: "ERR_LEGACY_SCHEMA" }),
    );
    fs.writeFileSync(packConfig, manifest);
    initProject(project, { packSource: `file:${pack}` });
    fs.writeFileSync(path.join(project, ".ai-project.local.yaml"), "roster: {builder: [local]}\n");
    expect(doctorProject(project).diagnostics).toContainEqual(
      expect.objectContaining({ code: "ERR_LEGACY_SCHEMA" }),
    );
  });

  it("refuses stale or absent-file write expectations without changing existing bytes", () => {
    const root = mkTmp("expected-file");
    const file = path.join(root, "existing.md");
    fs.writeFileSync(file, "updated note");
    for (const expected of [null, Buffer.from("previous note")]) {
      expect(() => atomicWriteFile(root, file, "replacement", undefined, expected)).toThrow(
        expect.objectContaining({ code: "ERR_CONCURRENT_WRITE" }),
      );
      expect(fs.readFileSync(file, "utf8")).toBe("updated note");
    }
  });

  it("fails pack init cleanly when requested identity is invalid", () => {
    const root = mkTmp("bad-pack-name");
    expect(() => initPack(root, { name: "not a slug" })).toThrow(
      expect.objectContaining({ code: "ERR_SCHEMA" }),
    );
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it("skips rebuilding an intact projection on no-op sync while still repairing drift", () => {
    const project = mkTmp("sync-fast-path");
    initProject(project, { packSource: `file:${STARTER_PACK}` });
    const wfDir = path.join(project, ".ai-workflow");
    const lockPath = path.join(wfDir, ".lock.json");
    const initialInode = fs.lstatSync(wfDir).ino;
    const initialLock = fs.readFileSync(lockPath, "utf8");

    // 1. Clean second sync takes the fast path without recreating .ai-workflow/
    const noop = syncProject(project);
    expect(noop.agents_md_updated).toBe(false);
    expect(fs.lstatSync(wfDir).ino).toBe(initialInode);
    expect(fs.readFileSync(lockPath, "utf8")).toBe(initialLock);

    // 2. Managed block drift in AGENTS.md is repaired without replacing an intact projection
    const agentsPath = path.join(project, "AGENTS.md");
    fs.writeFileSync(
      agentsPath,
      fs.readFileSync(agentsPath, "utf8").replace("starter", "tampered"),
    );
    const repairedAgents = syncProject(project);
    expect(repairedAgents.agents_md_updated).toBe(true);
    expect(fs.lstatSync(wfDir).ino).toBe(initialInode);
    expect(doctorProject(project).ok).toBe(true);

    // 3. Tampered file inside .ai-workflow/ triggers a full atomic rebuild
    fs.appendFileSync(path.join(wfDir, "config.yaml"), "\n# drifted\n");
    syncProject(project);
    expect(fs.lstatSync(wfDir).ino).not.toBe(initialInode);
    expect(doctorProject(project).ok).toBe(true);

    // 4. Overly permissive .ai-workflow/ mode on POSIX triggers a full rebuild back to 0700
    if (process.platform !== "win32") {
      const rebuiltInode = fs.lstatSync(wfDir).ino;
      fs.chmodSync(wfDir, 0o755);
      syncProject(project);
      expect(fs.lstatSync(wfDir).ino).not.toBe(rebuiltInode);
      expect(fs.lstatSync(wfDir).mode & 0o077).toBe(0);
    }
  });

  it("enforces path confinement, symlink rejection, and exclusive creation in writeStagedFile", () => {
    const root = mkTmp("staged-write-safety");
    const staging = path.join(root, "staging");
    const outside = path.join(root, "outside.txt");
    fs.mkdirSync(staging, { mode: 0o700 });
    fs.writeFileSync(outside, "do not touch");

    expect(() => writeStagedFile(staging, outside, "escaped")).toThrow(
      expect.objectContaining({ code: "ERR_PATH_ESCAPE" }),
    );
    const file = path.join(staging, "nested", "hello.txt");
    writeStagedFile(staging, file, "first");
    expect(fs.readFileSync(file, "utf8")).toBe("first");
    expect(() => writeStagedFile(staging, file, "second")).toThrow();

    const link = path.join(staging, "link.txt");
    fs.symlinkSync(outside, link);
    expect(() => writeStagedFile(staging, link, "overwrite")).toThrow();
    expect(fs.readFileSync(outside, "utf8")).toBe("do not touch");

    fs.renameSync(path.dirname(file), path.join(staging, "original"));
    fs.symlinkSync(root, path.dirname(file), "dir");
    expect(() => writeStagedFile(staging, path.join(staging, "nested", "new.txt"), "data")).toThrow(
      expect.objectContaining({ code: "ERR_SYMLINK_ESCAPE" }),
    );
    expect(fs.existsSync(path.join(root, "new.txt"))).toBe(false);
  });

  it("rejects a same-size change while reading a bounded file", () => {
    const root = mkTmp("read-snapshot");
    const file = path.join(root, "data.txt");
    fs.writeFileSync(file, "before");
    const read = fs.readSync;
    const spy = vi.spyOn(fs, "readSync").mockImplementation((...args) => {
      const count = Reflect.apply(read, fs, args);
      fs.writeFileSync(file, "update");
      fs.utimesSync(file, 1, 1);
      return count;
    });
    try {
      expect(() => readBufferSafe(root, file, 6)).toThrow(
        expect.objectContaining({ code: "ERR_CONCURRENT_READ" }),
      );
    } finally {
      spy.mockRestore();
    }
    expect(readBufferSafe(root, file, 6).toString()).toBe("update");
  });

  it("rejects a different file at the requested path after opening the original", () => {
    const root = mkTmp("read-replaced-path");
    const file = path.join(root, "data.txt");
    const replacement = path.join(root, "replacement.txt");
    fs.writeFileSync(file, "original");
    fs.writeFileSync(replacement, "replaced");
    const fstat = fs.fstatSync;
    const spy = vi.spyOn(fs, "fstatSync").mockImplementationOnce((...args) => {
      fs.renameSync(replacement, file);
      return Reflect.apply(fstat, fs, args);
    });
    try {
      expect(() => readBufferSafe(root, file, 8)).toThrow(
        expect.objectContaining({ code: "ERR_CONCURRENT_READ" }),
      );
    } finally {
      spy.mockRestore();
    }
    expect(readBufferSafe(root, file, 8).toString()).toBe("replaced");
  });

  it.each([".lock.json", "roles/builder.md"])(
    "rebuilds a projection with a byte-identical hard link at %s",
    (relative) => {
      const root = mkTmp("projection-hardlink");
      const project = path.join(root, "project");
      initProject(project, { packSource: `file:${STARTER_PACK}` });
      const file = path.join(project, ".ai-workflow", relative);
      const original = fs.readFileSync(file);
      const external = path.join(root, "other-copy");
      fs.linkSync(file, external);

      expect(doctorProject(project).diagnostics).toContainEqual(
        expect.objectContaining({ code: "PROJECTION_HARDLINK" }),
      );
      syncProject(project);
      expect(fs.lstatSync(file).nlink).toBe(1);
      expect(fs.lstatSync(file).ino).not.toBe(fs.lstatSync(external).ino);
      expect(fs.readFileSync(external)).toEqual(original);
      expect(doctorProject(project).ok).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")("repairs executable projection files", () => {
    const project = mkTmp("projection-mode");
    initProject(project, { packSource: `file:${STARTER_PACK}` });
    const file = path.join(project, ".ai-workflow/roles/builder.md");
    fs.chmodSync(file, 0o755);

    expect(doctorProject(project).diagnostics).toContainEqual(
      expect.objectContaining({ code: "PROJECTION_PERMISSIONS" }),
    );
    syncProject(project);
    expect(fs.lstatSync(file).mode & 0o133).toBe(0);
    expect(doctorProject(project).ok).toBe(true);
  });

  it.each([
    "same-size edit",
    "hidden directory",
    "missing file",
    "duplicate contents via symlink",
    "lock timestamp",
  ])("rebuilds projection drift caused by %s", (drift) => {
    const project = mkTmp("projection-drift");
    initProject(project, { packSource: `file:${STARTER_PACK}` });
    const wfDir = path.join(project, ".ai-workflow");
    const file = path.join(wfDir, "roles/builder.md");
    const original = fs.readFileSync(file);
    const outside = path.join(project, "other-copy.md");
    const inode = fs.lstatSync(wfDir).ino;
    if (drift === "same-size edit") {
      fs.writeFileSync(file, Buffer.alloc(original.length, 0x78));
    } else if (drift === "hidden directory") {
      fs.mkdirSync(path.join(wfDir, ".unexpected"));
    } else if (drift === "lock timestamp") {
      const lock = path.join(wfDir, ".lock.json");
      fs.writeFileSync(
        lock,
        fs.readFileSync(lock, "utf8").replace(/"synced_at": "[^"]+"/, '"synced_at": "invalid"'),
      );
    } else {
      fs.unlinkSync(file);
      if (drift === "duplicate contents via symlink") {
        fs.writeFileSync(outside, original);
        fs.symlinkSync(outside, file);
      }
    }

    expect(doctorProject(project).ok).toBe(false);
    syncProject(project);
    expect(fs.lstatSync(wfDir).ino).not.toBe(inode);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(file)).toEqual(original);
    if (drift === "duplicate contents via symlink")
      expect(fs.readFileSync(outside)).toEqual(original);
    expect(doctorProject(project).ok).toBe(true);
  });

  it("rolls back a managed file edit when the projection changes during fast-path sync", () => {
    const project = mkTmp("concurrent-fast-sync");
    initProject(project, { packSource: `file:${STARTER_PACK}` });
    const wfDir = path.join(project, ".ai-workflow");
    const agentsPath = path.join(project, "AGENTS.md");
    const original = fs.readFileSync(agentsPath, "utf8").replace("starter", "tampered");
    fs.writeFileSync(agentsPath, original);
    const concurrentFile = path.join(wfDir, ".concurrent");
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      if (to === agentsPath && !fs.existsSync(concurrentFile))
        fs.writeFileSync(concurrentFile, "new");
    });
    try {
      expect(() => syncProject(project)).toThrow(
        expect.objectContaining({ code: "ERR_CONCURRENT_READ" }),
      );
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(agentsPath, "utf8")).toBe(original);
    expect(fs.readFileSync(concurrentFile, "utf8")).toBe("new");
    expect(fs.existsSync(path.join(project, ".ai-workflow.lock"))).toBe(false);
    syncProject(project);
    expect(doctorProject(project).ok).toBe(true);
  });

  it("does not publish sync, generator or public archive files when the staging flush fails", () => {
    const root = mkTmp("staging-fsync");
    const project = path.join(root, "project");
    initProject(project, { packSource: `file:${STARTER_PACK}` });
    const wfDir = path.join(project, ".ai-workflow");
    const extra = path.join(wfDir, ".keep-until-sync-succeeds");
    const lock = fs.readFileSync(path.join(wfDir, ".lock.json"));
    const archive = createDeterministicTarGz([{ path: "file.md", data: Buffer.from("entry") }]);
    const extractDir = path.join(root, "extracted");
    const spy = vi.spyOn(fs, "fsyncSync").mockImplementation(() => {
      throw new Error("fixture flush failure");
    });
    try {
      expect(() => createTask(project, "flush-failure")).toThrow("fixture flush failure");
      fs.writeFileSync(extra, "old projection");
      expect(() => syncProject(project)).toThrow("fixture flush failure");
      expect(() => extractTarGzSafe(archive, extractDir)).toThrow("fixture flush failure");
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(extra, "utf8")).toBe("old projection");
    expect(fs.readFileSync(path.join(wfDir, ".lock.json"))).toEqual(lock);
    expect(
      fs.readdirSync(project).filter((entry) => entry.startsWith(".ai-workflow.__txn-")),
    ).toEqual([]);
    expect(fs.readdirSync(path.join(project, "docs/wip"))).toEqual(["README.md"]);
    expect(fs.readdirSync(extractDir)).toEqual([]);
  });
});

describe("Workflow uninstallation (wf uninstall)", () => {
  it("cleanly uninstalls a freshly initialized project while preserving scaffold and generated business files", () => {
    const project = mkTmp("uninstall-fresh");
    initProject(project, { packSource: `file:${STARTER_PACK}` });
    fs.writeFileSync(path.join(project, ".ai-project.local.yaml"), "config: { local: true }\n");
    syncProject(project);
    createTask(project, "feat-keep", { title: "保留任务" });

    const res = uninstallProject(project);
    expect(res.dry_run).toBe(false);
    expect(res.removed_dirs).toEqual([".ai-workflow"]);
    expect(res.removed_files).toEqual([
      ".ai-project.local.yaml",
      ".ai-project.yaml",
      ".gitignore",
      "AGENTS.md",
    ]);
    expect(res.updated_files).toEqual([]);
    expect(res.preserved_paths).toEqual([]);

    expect(fs.existsSync(path.join(project, ".ai-workflow"))).toBe(false);
    expect(fs.existsSync(path.join(project, ".ai-project.yaml"))).toBe(false);
    expect(fs.existsSync(path.join(project, ".ai-project.local.yaml"))).toBe(false);
    expect(fs.existsSync(path.join(project, "AGENTS.md"))).toBe(false);
    expect(fs.existsSync(path.join(project, ".gitignore"))).toBe(false);
    expect(fs.existsSync(path.join(project, ".ai-workflow.lock"))).toBe(false);
    expect(
      fs.readdirSync(project).filter((entry) => entry.startsWith(".ai-workflow.__txn-")),
    ).toEqual([]);

    // Scaffold and generated task files remain untouched
    expect(fs.existsSync(path.join(project, "docs/README.md"))).toBe(true);
    expect(fs.existsSync(path.join(project, "docs/wip/feat-keep/00-state.yaml"))).toBe(true);
  });

  it("strips only managed blocks from pre-existing AGENTS.md and .gitignore preserving BOM/CRLF and user content", () => {
    const project = mkTmp("uninstall-preserve-user");
    const origAgents = "# My Project\n\nCustom engineering rules.\n";
    const origGitignore = "\uFEFFnode_modules/\r\ndist/\r\n";
    fs.writeFileSync(path.join(project, "AGENTS.md"), origAgents, "utf8");
    fs.writeFileSync(path.join(project, ".gitignore"), origGitignore, "utf8");

    initProject(project, { packSource: `file:${STARTER_PACK}` });
    expect(fs.readFileSync(path.join(project, "AGENTS.md"), "utf8")).toContain(AGENTS_BLOCK_START);

    const res = uninstallProject(project);
    expect(res.removed_dirs).toEqual([".ai-workflow"]);
    expect(res.removed_files).toEqual([".ai-project.yaml"]);
    expect(res.updated_files).toEqual([".gitignore", "AGENTS.md"]);

    expect(fs.readFileSync(path.join(project, "AGENTS.md"), "utf8")).toBe(origAgents);
    expect(fs.readFileSync(path.join(project, ".gitignore"), "utf8")).toBe(origGitignore);
  });

  it("preserves .ai-overrides directories by default and removes them with purge: true", () => {
    const project = mkTmp("uninstall-overrides");
    execFileSync("git", ["init", "-q"], { cwd: project });
    initProject(project, { packSource: `file:${STARTER_PACK}` });
    fs.mkdirSync(path.join(project, ".ai-overrides"), { recursive: true });
    fs.writeFileSync(path.join(project, ".ai-overrides/constitution.append.md"), "## Team rule\n");
    fs.mkdirSync(path.join(project, ".ai-overrides.local"), { recursive: true });
    fs.writeFileSync(path.join(project, ".ai-overrides.local/note.md"), "personal\n");
    syncProject(project);

    // Dry run previews without mutating disk or creating lockfile
    const preview = uninstallProject(project, { dryRun: true });
    expect(preview.dry_run).toBe(true);
    expect(preview.removed_dirs).toEqual([".ai-workflow"]);
    expect(preview.updated_files).toEqual([".gitignore"]);
    expect(preview.preserved_paths).toEqual([".ai-overrides", ".ai-overrides.local"]);
    expect(fs.existsSync(path.join(project, ".ai-workflow"))).toBe(true);
    expect(fs.existsSync(path.join(project, ".ai-project.yaml"))).toBe(true);
    expect(fs.existsSync(path.join(project, ".ai-workflow.lock"))).toBe(false);

    // Default uninstall preserves overrides
    const defaultRes = uninstallProject(project);
    expect(defaultRes.removed_dirs).toEqual([".ai-workflow"]);
    expect(defaultRes.updated_files).toEqual([".gitignore"]);
    expect(defaultRes.preserved_paths).toEqual([".ai-overrides", ".ai-overrides.local"]);
    expect(fs.existsSync(path.join(project, ".ai-overrides/constitution.append.md"))).toBe(true);
    expect(fs.existsSync(path.join(project, ".ai-overrides.local/note.md"))).toBe(true);
    expect(
      execFileSync("git", ["check-ignore", ".ai-overrides.local/note.md"], {
        cwd: project,
        encoding: "utf8",
      }).trim(),
    ).toBe(".ai-overrides.local/note.md");
    expect(uninstallProject(project).updated_files).toEqual([]);

    // Purge removes remaining override directories
    const purgeRes = uninstallProject(project, { purge: true });
    expect(purgeRes.removed_dirs).toEqual([".ai-overrides", ".ai-overrides.local"]);
    expect(purgeRes.removed_files).toEqual([".gitignore"]);
    expect(purgeRes.preserved_paths).toEqual([]);
    expect(fs.existsSync(path.join(project, ".ai-overrides"))).toBe(false);
    expect(fs.existsSync(path.join(project, ".ai-overrides.local"))).toBe(false);
  });

  it("refuses unmanaged .ai-workflow, rejects symlinks, rolls back mid-transaction failure, and is idempotent", () => {
    // 1. Unmanaged .ai-workflow is refused before touching any other file
    const unmanaged = mkTmp("uninstall-unmanaged");
    initProject(unmanaged, { packSource: `file:${STARTER_PACK}` });
    fs.unlinkSync(path.join(unmanaged, ".ai-workflow", ".lock.json"));
    expect(() => uninstallProject(unmanaged)).toThrow(
      expect.objectContaining({ code: "ERR_UNMANAGED_WORKFLOW_DIR" }),
    );
    expect(fs.existsSync(path.join(unmanaged, ".ai-project.yaml"))).toBe(true);
    expect(fs.existsSync(path.join(unmanaged, "AGENTS.md"))).toBe(true);

    // 2. Rollback restores deleted files and edited AGENTS.md if directory move fails
    const rollbackProj = mkTmp("uninstall-rollback");
    fs.writeFileSync(path.join(rollbackProj, "AGENTS.md"), "# Keep Me\n");
    initProject(rollbackProj, { packSource: `file:${STARTER_PACK}` });
    const localConfig = path.join(rollbackProj, ".ai-project.local.yaml");
    fs.writeFileSync(localConfig, "config: { local: true }\n", { mode: 0o600 });
    const originalMode = fs.statSync(localConfig).mode;
    const agentsBefore = fs.readFileSync(path.join(rollbackProj, "AGENTS.md"), "utf8");
    const configBefore = fs.readFileSync(path.join(rollbackProj, ".ai-project.yaml"), "utf8");
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (path.basename(String(from)) === ".ai-workflow") {
        throw new Error("fixture uninstall failure");
      }
      rename(from, to);
    });
    try {
      expect(() => uninstallProject(rollbackProj)).toThrow("fixture uninstall failure");
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(path.join(rollbackProj, "AGENTS.md"), "utf8")).toBe(agentsBefore);
    expect(fs.readFileSync(path.join(rollbackProj, ".ai-project.yaml"), "utf8")).toBe(configBefore);
    expect(fs.readFileSync(localConfig, "utf8")).toBe("config: { local: true }\n");
    expect(fs.statSync(localConfig).mode).toBe(originalMode);
    expect(fs.existsSync(path.join(rollbackProj, ".ai-workflow", ".lock.json"))).toBe(true);

    // 3. Idempotent on clean directory & throws ERR_PROJECT_NOT_FOUND on missing directory
    const empty = mkTmp("uninstall-empty");
    expect(uninstallProject(empty)).toEqual({
      project_dir: empty,
      dry_run: false,
      removed_files: [],
      removed_dirs: [],
      updated_files: [],
      preserved_paths: [],
    });
    expect(() => uninstallProject(path.join(empty, "does-not-exist"))).toThrow(
      expect.objectContaining({ code: "ERR_PROJECT_NOT_FOUND", exitCode: 2 }),
    );
  });

  it("supports wf uninstall CLI with --dry-run, --purge, --json, and human-readable output", () => {
    const ws = mkTmp("uninstall-cli");
    const projectDir = path.join(ws, "app");
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      stdout: (s: string) => out.push(s),
      stderr: (s: string) => err.push(s),
      cwd: ws,
    };

    expect(runCli(["init", projectDir, "--pack", `file:${STARTER_PACK}`, "--json"], io)).toBe(0);
    fs.mkdirSync(path.join(projectDir, ".ai-overrides"), { recursive: true });
    fs.writeFileSync(path.join(projectDir, ".ai-overrides/custom.md"), "# custom\n");

    expect(runCli(["uninstall", projectDir, "--dry-run", "--json"], io)).toBe(0);
    const dryPayload = JSON.parse(out.at(-1) ?? "{}");
    expect(dryPayload).toMatchObject({
      ok: true,
      dry_run: true,
      removed_dirs: [".ai-workflow"],
      preserved_paths: [".ai-overrides"],
    });
    expect(fs.existsSync(path.join(projectDir, ".ai-workflow"))).toBe(true);

    expect(runCli(["uninstall", projectDir], io)).toBe(0);
    expect(out.some((line) => line.includes("Uninstalled AI_Workflow"))).toBe(true);
    expect(out.some((line) => line.includes("Preserved: .ai-overrides"))).toBe(true);

    expect(runCli(["uninstall", projectDir, "--purge", "--json"], io)).toBe(0);
    const purgePayload = JSON.parse(out.at(-1) ?? "{}");
    expect(purgePayload).toMatchObject({
      ok: true,
      removed_dirs: [".ai-overrides"],
      preserved_paths: [],
    });

    // Running uninstall again is a clean no-op
    expect(runCli(["uninstall", projectDir], io)).toBe(0);
    expect(out.at(-1)).toContain("No AI_Workflow installation found");
    expect(err).toEqual([]);
  });
});
