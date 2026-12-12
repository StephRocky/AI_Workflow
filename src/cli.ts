import path from "node:path";
import { parseArgs } from "node:util";
import packageMetadata from "../package.json" with { type: "json" };
import {
  bundlePack,
  doctorProject,
  generateFromTemplate,
  initPack,
  initProject,
  syncProject,
  uninstallProject,
  validatePack,
} from "./engine.js";
import { type DiagnosticItem, WfError } from "./types.js";

export const CLI_VERSION = packageMetadata.version;

export interface CliIO {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  cwd?: string;
}

const HELP_TEXT = `wf (AI_Workflow v${CLI_VERSION}) — Zero-opinion, layered-inheritance AI workflow micro-kernel CLI

Usage:
  wf init [dir] --pack <source> [--ref <ref>] [--subdir <path>] [--sha256 <digest>] [--force] [--json]
  wf sync [dir] [--json]
  wf uninstall [dir] [--purge] [--dry-run] [--json]
  wf new <generator> <id> [dir] [--title <title>] [--var key=val ...] [--json]
  wf task <id> [dir] [--title <title>] [--var key=val ...] [--json]   (shortcut for "wf new task <id>")
  wf doctor [dir] [--json]
  wf pack init <dir> [--name <name>] [--description <text>] [--extends <source>] [--json]
  wf pack validate <dir> [--json]
  wf pack bundle <dir> [--out <file.tgz>] [--json]

Pack source protocols:
  file:<path>                     Local directory or monorepo pack
  git+ssh://...[#ref]             Private enterprise Git repository (supports --subdir)
  git+https://...[#ref]           HTTPS Git repository (supports --subdir)
  tgz:<path>                      Offline .tgz bundle (optional SHA-256 verification)
  npm:<package-name>              Installed npm package (public or private registry)

Exit codes:
  0  Success
  1  Runtime / health check error
  2  Argument, schema, or safety policy violation
`;

function formatDiagnostics(items: DiagnosticItem[]): string[] {
  return items.map((d) => {
    const tag = `[${d.level.toUpperCase()}]`;
    const loc = d.path ? ` (${d.path})` : "";
    return `${tag} ${d.code}${loc}: ${d.message}`;
  });
}

function parseKeyValueVars(raw?: string[]): Record<string, string> {
  const vars: Record<string, string> = Object.create(null);
  if (!raw) return vars;
  for (const item of raw) {
    const eq = item.indexOf("=");
    if (eq <= 0) {
      throw new WfError("ERR_INVALID_VAR", `Invalid --var "${item}". Expected key=value.`, 2);
    }
    const key = item.slice(0, eq);
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(key) || Object.hasOwn(vars, key.toUpperCase())) {
      throw new WfError("ERR_INVALID_VAR", `Invalid or duplicate --var key "${key}".`, 2);
    }
    vars[key.toUpperCase()] = item.slice(eq + 1);
  }
  return vars;
}

function safeLine(value: string): string {
  return value.replace(
    /[\p{Cc}\p{Cf}\u2028\u2029]/gu,
    (ch) => `\\u{${ch.codePointAt(0)?.toString(16)}}`,
  );
}

export function runCli(argv: string[], customIo?: CliIO): number {
  const io: CliIO = customIo ?? {
    stdout: (s) => process.stdout.write(`${s}\n`),
    stderr: (s) => process.stderr.write(`${s}\n`),
    cwd: process.cwd(),
  };
  const cwd = io.cwd ?? process.cwd();
  const separator = argv.indexOf("--");
  const isJson = (separator === -1 ? argv : argv.slice(0, separator)).includes("--json");
  const target = (positionals: string[], max = 1): string => {
    if (positionals.length > max) {
      throw new WfError("ERR_INVALID_ARGS", "Unexpected positional arguments.", 2);
    }
    const value = positionals[max - 1];
    return value ? path.resolve(cwd, value) : cwd;
  };

  const emit = (payload: unknown, humanLines: string[]): void => {
    if (isJson) {
      io.stdout(JSON.stringify(payload, null, 2));
    } else {
      for (const line of humanLines) {
        io.stdout(safeLine(line));
      }
    }
  };

  try {
    if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help" || argv[0] === "help") {
      io.stdout(HELP_TEXT.trimEnd());
      return 0;
    }
    if (argv[0] === "-v" || argv[0] === "--version") {
      emit({ version: CLI_VERSION }, [`wf ${CLI_VERSION}`]);
      return 0;
    }

    const cmd = argv[0];
    const rest = argv.slice(1);

    if (cmd === "init") {
      const parsed = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          pack: { type: "string", short: "p" },
          ref: { type: "string" },
          subdir: { type: "string" },
          sha256: { type: "string" },
          force: { type: "boolean", default: false },
          json: { type: "boolean", default: false },
          "cache-dir": { type: "string" },
        },
      });
      if (!parsed.values.pack) {
        throw new WfError(
          "ERR_MISSING_ARG",
          'Missing required option "--pack <source>". Example: wf init . --pack file:../packs/starter',
          2,
        );
      }
      const targetDir = target(parsed.positionals);
      const initOpts: Parameters<typeof initProject>[1] = {
        packSource: parsed.values.pack,
        force: parsed.values.force ?? false,
      };
      if (parsed.values.ref !== undefined) initOpts.packRef = parsed.values.ref;
      if (parsed.values.subdir !== undefined) initOpts.packSubdir = parsed.values.subdir;
      if (parsed.values.sha256 !== undefined) initOpts.packSha256 = parsed.values.sha256;
      if (parsed.values["cache-dir"] !== undefined) initOpts.cacheDir = parsed.values["cache-dir"];

      const res = initProject(targetDir, initOpts);
      emit({ ok: true, ...res }, [
        `[OK] Initialized "${res.project_dir}" with pack ${res.sync.pack_name}@${res.sync.pack_version}`,
        `     Created: ${res.created_files.length} file(s), Skipped: ${res.skipped_files.length} file(s), Projected: ${res.sync.projected_files} file(s)`,
        ...(res.sync.cleanup_pending
          ? [`[WARN] Transaction cleanup pending at "${res.sync.cleanup_pending}".`]
          : []),
      ]);
      return 0;
    }

    if (cmd === "sync") {
      const parsed = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          json: { type: "boolean", default: false },
          "cache-dir": { type: "string" },
        },
      });
      const targetDir = target(parsed.positionals);
      const opts =
        parsed.values["cache-dir"] !== undefined
          ? { cacheDir: parsed.values["cache-dir"] }
          : undefined;
      const res = syncProject(targetDir, opts);
      emit({ ok: true, ...res }, [
        `[OK] Synced "${res.project_dir}" <- ${res.pack_name}@${res.pack_version} (${res.pack_digest.slice(0, 12)})`,
        `     Projected: ${res.projected_files} file(s)`,
        ...(res.cleanup_pending
          ? [`[WARN] Transaction cleanup pending at "${res.cleanup_pending}".`]
          : []),
      ]);
      return 0;
    }

    if (cmd === "uninstall") {
      const parsed = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          purge: { type: "boolean", default: false },
          "dry-run": { type: "boolean", default: false },
          json: { type: "boolean", default: false },
        },
      });
      const targetDir = target(parsed.positionals);
      const res = uninstallProject(targetDir, {
        purge: parsed.values.purge ?? false,
        dryRun: parsed.values["dry-run"] ?? false,
      });
      const hasChanges =
        res.removed_files.length > 0 || res.removed_dirs.length > 0 || res.updated_files.length > 0;
      const prefix = res.dry_run ? "[DRY-RUN]" : "[OK]";
      const lines = hasChanges
        ? [
            `${prefix} ${res.dry_run ? "Would uninstall" : "Uninstalled"} AI_Workflow from "${res.project_dir}"`,
            `     Removed: ${res.removed_files.length} file(s), ${res.removed_dirs.length} dir(s), Updated: ${res.updated_files.length} file(s)`,
          ]
        : [`${prefix} No AI_Workflow installation found in "${res.project_dir}"`];
      if (res.preserved_paths.length > 0) {
        lines.push(`     Preserved: ${res.preserved_paths.join(", ")} (pass --purge to remove)`);
      }
      if (res.cleanup_pending) {
        lines.push(`[WARN] Transaction cleanup pending at "${res.cleanup_pending}".`);
      }
      emit({ ok: true, ...res }, lines);
      return 0;
    }

    if (cmd === "new" || cmd === "task") {
      const parsed = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          title: { type: "string", short: "t" },
          var: { type: "string", short: "v", multiple: true },
          json: { type: "boolean", default: false },
          "cache-dir": { type: "string" },
        },
      });
      let generatorName: string;
      let itemId: string | undefined;
      let targetDir: string;
      if (cmd === "task") {
        generatorName = "task";
        itemId = parsed.positionals[0];
        if (!itemId) {
          throw new WfError(
            "ERR_MISSING_ARG",
            "Usage: wf task <id> [dir] [--title <title>] [--var key=val ...]",
            2,
          );
        }
        targetDir = target(parsed.positionals, 2);
      } else {
        const gen = parsed.positionals[0];
        itemId = parsed.positionals[1];
        if (!gen || !itemId) {
          throw new WfError(
            "ERR_MISSING_ARG",
            "Usage: wf new <generator> <id> [dir] [--title <title>] [--var key=val ...]",
            2,
          );
        }
        generatorName = gen;
        targetDir = target(parsed.positionals, 3);
      }
      const vars = parseKeyValueVars(parsed.values.var);
      const genOpts: Parameters<typeof generateFromTemplate>[3] = { vars };
      if (parsed.values.title !== undefined) genOpts.title = parsed.values.title;
      if (parsed.values["cache-dir"] !== undefined) genOpts.cacheDir = parsed.values["cache-dir"];
      const res = generateFromTemplate(targetDir, generatorName, itemId, genOpts);
      emit({ ok: true, ...res }, [
        `[OK] Generated ${res.generator} "${res.id}" (${res.created_files.length} file(s))`,
        `     Directory: ${res.output_dir}`,
      ]);
      return 0;
    }

    if (cmd === "doctor") {
      const parsed = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          json: { type: "boolean", default: false },
          "cache-dir": { type: "string" },
        },
      });
      const targetDir = target(parsed.positionals);
      const opts =
        parsed.values["cache-dir"] !== undefined
          ? { cacheDir: parsed.values["cache-dir"] }
          : undefined;
      const report = doctorProject(targetDir, opts);
      emit(report, formatDiagnostics(report.diagnostics));
      return report.ok ? 0 : 1;
    }

    if (cmd === "pack") {
      const sub = rest[0];
      const subRest = rest.slice(1);
      if (sub === "init") {
        const parsed = parseArgs({
          args: subRest,
          allowPositionals: true,
          options: {
            name: { type: "string", short: "n" },
            description: { type: "string", short: "d" },
            extends: { type: "string", short: "e" },
            json: { type: "boolean", default: false },
          },
        });
        const targetDir = parsed.positionals[0];
        if (!targetDir) {
          throw new WfError(
            "ERR_MISSING_ARG",
            "Usage: wf pack init <dir> [--name <name>] [--description <text>] [--extends <source>]",
            2,
          );
        }
        const resolvedPackDir = target(parsed.positionals);
        const packOpts: Parameters<typeof initPack>[1] = {};
        if (parsed.values.name !== undefined) packOpts.name = parsed.values.name;
        if (parsed.values.description !== undefined)
          packOpts.description = parsed.values.description;
        if (parsed.values.extends !== undefined) packOpts.extendsSource = parsed.values.extends;
        const res = initPack(resolvedPackDir, packOpts);
        emit({ ok: true, ...res }, [
          `[OK] Initialized custom workflow pack at "${res.pack_dir}" (${res.created_files.length} files)`,
        ]);
        return 0;
      }

      if (sub === "validate") {
        const parsed = parseArgs({
          args: subRest,
          allowPositionals: true,
          options: {
            json: { type: "boolean", default: false },
            "cache-dir": { type: "string" },
          },
        });
        const targetDir = target(parsed.positionals);
        const opts =
          parsed.values["cache-dir"] !== undefined
            ? { cacheDir: parsed.values["cache-dir"] }
            : undefined;
        const report = validatePack(targetDir, opts);
        emit(report, formatDiagnostics(report.diagnostics));
        return report.ok ? 0 : 2;
      }

      if (sub === "bundle") {
        const parsed = parseArgs({
          args: subRest,
          allowPositionals: true,
          options: {
            out: { type: "string", short: "o" },
            json: { type: "boolean", default: false },
            "cache-dir": { type: "string" },
          },
        });
        const targetDir = target(parsed.positionals);
        const bundleOpts: Parameters<typeof bundlePack>[1] = {};
        if (parsed.values.out !== undefined)
          bundleOpts.outFile = path.resolve(cwd, parsed.values.out);
        if (parsed.values["cache-dir"] !== undefined)
          bundleOpts.cacheDir = parsed.values["cache-dir"];
        const res = bundlePack(targetDir, bundleOpts);
        emit({ ok: true, ...res }, [
          `[OK] Bundled ${res.pack_name}@${res.pack_version} -> ${res.output_path} (${res.file_count} files, ${res.bytes} bytes)`,
          `     SHA-256: ${res.sha256}`,
        ]);
        return 0;
      }

      throw new WfError(
        "ERR_UNKNOWN_SUBCOMMAND",
        `Unknown "wf pack" subcommand "${sub ?? ""}". Expected: init | validate | bundle.`,
        2,
      );
    }

    throw new WfError("ERR_UNKNOWN_COMMAND", `Unknown command "${cmd}". Run "wf --help".`, 2);
  } catch (err) {
    if (err instanceof WfError) {
      if (isJson) {
        io.stdout(
          JSON.stringify(
            {
              ok: false,
              error: {
                code: err.code,
                message: err.message,
                exit_code: err.exitCode,
              },
            },
            null,
            2,
          ),
        );
      } else {
        io.stderr(safeLine(`[FAIL] (${err.code}) ${err.message}`));
      }
      return err.exitCode;
    }

    const message = (err as Error).message ?? String(err);
    const isArgError = (err as { code?: string }).code?.startsWith("ERR_PARSE_ARGS_") === true;
    const exitCode = isArgError ? 2 : 1;
    const code = isArgError ? "ERR_INVALID_ARGS" : "ERR_INTERNAL";
    if (isJson) {
      io.stdout(
        JSON.stringify(
          {
            ok: false,
            error: { code, message, exit_code: exitCode },
          },
          null,
          2,
        ),
      );
    } else {
      io.stderr(safeLine(`[FAIL] (${code}) ${message}`));
    }
    return exitCode;
  }
}
