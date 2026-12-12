export type ExitCode = 0 | 1 | 2;

export class WfError extends Error {
  readonly code: string;
  readonly exitCode: 1 | 2;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    exitCode: 1 | 2 = 1,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "WfError";
    this.code = code;
    this.exitCode = exitCode;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export type LocaleCode = "zh";

export type TemplateVarValue = string | number | boolean;

export type ConfigValue =
  | string
  | number
  | boolean
  | null
  | ConfigValue[]
  | { [key: string]: ConfigValue };

export type ConfigObject = { [key: string]: ConfigValue };

export type PackEntrySpec = string | { file: string };

export type PackGitignoreSpec = string[] | { file: string };

export interface GeneratorSpec {
  output_dir: string;
  templates_dir?: string;
  default_vars?: Record<string, TemplateVarValue>;
}

export interface PackSourceRef {
  source: string;
  ref?: string;
  subdir?: string;
  sha256?: string;
}

export interface PackManifest {
  schema_version: 2;
  name: string;
  version: string;
  description: string;
  locale?: LocaleCode;
  extends?: PackSourceRef[];
  content_dir?: string;
  scaffold_dir?: string;
  entry?: PackEntrySpec;
  gitignore?: PackGitignoreSpec;
  config?: ConfigObject;
  generators?: Record<string, GeneratorSpec>;
}

export interface ResolvedSourceMeta {
  protocol: "file" | "git" | "tgz" | "npm";
  raw: string;
  resolvedPath: string;
  ref?: string;
  subdir?: string;
  commit?: string;
  sha256?: string;
}

export interface ResolvedPack {
  manifest: PackManifest;
  files: Map<string, Buffer>;
  digest: string;
  sourceChain: ResolvedSourceMeta[];
}

export interface ProjectConfig {
  schema_version: 2;
  workflow_enabled: boolean;
  locale?: LocaleCode;
  pack: PackSourceRef;
  config: ConfigObject;
}

export interface ProjectLockfile {
  schema_version: 2;
  pack_name: string;
  pack_version: string;
  pack_digest: string;
  config_digest: string;
  overlay_digest: string;
  sources: ResolvedSourceMeta[];
  synced_at: string;
}

export type DiagnosticLevel = "pass" | "info" | "warn" | "error";

export interface DiagnosticItem {
  level: DiagnosticLevel;
  code: string;
  message: string;
  path?: string;
}

export interface DoctorReport {
  ok: boolean;
  project_dir: string;
  pack_name?: string;
  pack_version?: string;
  diagnostics: DiagnosticItem[];
}

export interface PackValidationReport {
  ok: boolean;
  pack_dir: string;
  pack_name?: string;
  pack_version?: string;
  digest?: string;
  diagnostics: DiagnosticItem[];
}

export interface SyncResult {
  project_dir: string;
  pack_name: string;
  pack_version: string;
  pack_digest: string;
  overlay_digest: string;
  projected_files: number;
  agents_md_updated: boolean;
  cleanup_pending?: string;
}

export interface InitResult {
  project_dir: string;
  created_files: string[];
  skipped_files: string[];
  sync: SyncResult;
}

export interface UninstallResult {
  project_dir: string;
  dry_run: boolean;
  removed_files: string[];
  removed_dirs: string[];
  updated_files: string[];
  preserved_paths: string[];
  cleanup_pending?: string;
}

export interface GenerateResult {
  project_dir: string;
  generator: string;
  id: string;
  output_dir: string;
  vars: Record<string, string>;
  created_files: string[];
}

export interface PackBundleResult {
  pack_dir: string;
  pack_name: string;
  pack_version: string;
  output_path: string;
  sha256: string;
  file_count: number;
  bytes: number;
}
