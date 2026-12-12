import { isAlias, isMap, isScalar, parseDocument, stringify } from "yaml";
import { assertSafeRelativePath, portablePathKey } from "./fs-safe.js";
import { normalizeLocale } from "./i18n.js";
import {
  type ConfigObject,
  type ConfigValue,
  type GeneratorSpec,
  type LocaleCode,
  type PackEntrySpec,
  type PackGitignoreSpec,
  type PackManifest,
  type PackSourceRef,
  type ProjectConfig,
  type TemplateVarValue,
  WfError,
} from "./types.js";

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const TEMPLATE_VAR_KEY_RE = /^[A-Z][A-Z0-9_]*$/;
const VERSION_RE =
  /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_CONFIG_DEPTH = 16;

export const DEFAULT_CONTENT_DIR = "content";
const RESERVED_PROJECTION_KEYS: ReadonlySet<string> = new Set([".lock.json", "config.yaml"]);

export function isReservedProjectionPath(relative: string): boolean {
  return RESERVED_PROJECTION_KEYS.has(portablePathKey(relative.split("/")[0] ?? ""));
}

export function isPackMetadataPath(relative: string): boolean {
  const parts = portablePathKey(relative.replace(/\p{Default_Ignorable_Code_Point}/gu, "")).split(
    "/",
  );
  return parts.some(
    (part) => part === ".git" || part === "node_modules" || /~[0-9]+(?:\.|$)/.test(part),
  );
}

export type ParsedPackManifest = Omit<PackManifest, "generators"> & {
  generators?: Record<string, Partial<GeneratorSpec>>;
};

export function resolveContentDir(manifest: { content_dir?: string }): string {
  return manifest.content_dir ?? DEFAULT_CONTENT_DIR;
}

const PROJECT_CONTROL_ROOTS = new Set([
  "agents.md",
  ".gitignore",
  ".ai-project.yaml",
  ".ai-project.local.yaml",
  ".ai-workflow",
  ".ai-workflow.lock",
  ".ai-overrides",
  ".ai-overrides.local",
]);

export function isProjectControlPath(relative: string): boolean {
  const parts = portablePathKey(relative.replace(/\p{Default_Ignorable_Code_Point}/gu, "")).split(
    "/",
  );
  const first = parts[0] ?? "";
  return (
    PROJECT_CONTROL_ROOTS.has(first) ||
    first.startsWith(".ai-workflow.__txn-") ||
    parts.some((part) => part === ".git" || /~[0-9]+(?:\.|$)/.test(part))
  );
}

function projectControlSafePath(value: string): string {
  const rel = assertSafeRelativePath(value);
  if (isProjectControlPath(rel) || rel.split("/").some((segment) => segment.startsWith("."))) {
    throw new WfError("ERR_SCHEMA", "Project data paths cannot target dot/control paths.", 2);
  }
  return rel;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function expectString(obj: Record<string, unknown>, key: string, ctx: string): string {
  const val = obj[key];
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new WfError("ERR_SCHEMA", `${ctx}: "${key}" must be a non-empty string.`, 2);
  }
  return val.trim();
}

function optionalString(
  obj: Record<string, unknown>,
  key: string,
  ctx: string,
): string | undefined {
  const val = obj[key];
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new WfError("ERR_SCHEMA", `${ctx}: "${key}" must be a non-empty string if provided.`, 2);
  }
  return val.trim();
}

function sanitizeConfigValue(raw: unknown, ctx: string, depth: number): ConfigValue {
  if (depth > MAX_CONFIG_DEPTH) {
    throw new WfError(
      "ERR_SCHEMA",
      `${ctx}: config exceeds max nesting depth (${MAX_CONFIG_DEPTH}).`,
      2,
    );
  }
  if (raw === null || typeof raw === "string" || typeof raw === "boolean") {
    return raw;
  }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      throw new WfError("ERR_SCHEMA", `${ctx}: config numbers must be finite.`, 2);
    }
    return raw;
  }
  if (Array.isArray(raw)) {
    return raw.map((item, idx) => sanitizeConfigValue(item, `${ctx}[${idx}]`, depth + 1));
  }
  if (isRecord(raw)) {
    const out: ConfigObject = Object.create(null);
    for (const [k, v] of Object.entries(raw)) {
      if (FORBIDDEN_KEYS.has(k) || k.length === 0 || /\p{Cc}/u.test(k)) {
        throw new WfError("ERR_SCHEMA", `${ctx}: forbidden or invalid config key "${k}".`, 2);
      }
      if (v === undefined) continue;
      out[k] = sanitizeConfigValue(v, `${ctx}.${k}`, depth + 1);
    }
    return out;
  }
  throw new WfError("ERR_SCHEMA", `${ctx}: unsupported config value type.`, 2);
}

export function parseConfigObject(raw: unknown, ctx: string): ConfigObject {
  if (raw === undefined || raw === null) {
    return Object.create(null);
  }
  if (!isRecord(raw)) {
    throw new WfError("ERR_SCHEMA", `${ctx}: "config" must be a YAML mapping.`, 2);
  }
  return sanitizeConfigValue(raw, `${ctx}.config`, 0) as ConfigObject;
}

export function deepMergeConfig(
  base?: ConfigObject,
  override?: ConfigObject,
  depth = 0,
): ConfigObject {
  if (depth > MAX_CONFIG_DEPTH) {
    throw new WfError(
      "ERR_SCHEMA",
      `Merged config exceeds max nesting depth (${MAX_CONFIG_DEPTH}).`,
      2,
    );
  }
  const out: ConfigObject = Object.create(null);
  if (base) {
    for (const [k, v] of Object.entries(base)) {
      out[k] = cloneConfigValue(v);
    }
  }
  if (override) {
    for (const [k, v] of Object.entries(override)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      const prev = out[k];
      if (isConfigObject(prev) && isConfigObject(v)) {
        out[k] = deepMergeConfig(prev, v, depth + 1);
      } else {
        out[k] = cloneConfigValue(v);
      }
    }
  }
  return out;
}

function isConfigObject(val: ConfigValue | undefined): val is ConfigObject {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function cloneConfigValue(val: ConfigValue): ConfigValue {
  if (Array.isArray(val)) {
    return val.map(cloneConfigValue);
  }
  if (isConfigObject(val)) {
    const out: ConfigObject = Object.create(null);
    for (const [k, v] of Object.entries(val)) {
      out[k] = cloneConfigValue(v);
    }
    return out;
  }
  return val;
}

export function canonicalizeConfig(val: ConfigValue): ConfigValue {
  if (Array.isArray(val)) {
    return val.map(canonicalizeConfig);
  }
  if (isConfigObject(val)) {
    const out: ConfigObject = Object.create(null);
    for (const k of Object.keys(val).sort()) {
      const child = val[k];
      if (child !== undefined) {
        out[k] = canonicalizeConfig(child);
      }
    }
    return out;
  }
  return val;
}

function parsePackSourceRef(raw: unknown, ctx: string): PackSourceRef {
  if (typeof raw === "string" && raw.trim().length > 0) {
    return { source: raw.trim() };
  }
  if (!isRecord(raw)) {
    throw new WfError("ERR_SCHEMA", `${ctx}: pack source must be a string or object.`, 2);
  }
  const source = expectString(raw, "source", ctx);
  const ref = optionalString(raw, "ref", ctx);
  const subdir = optionalString(raw, "subdir", ctx);
  const sha256 = optionalString(raw, "sha256", ctx);
  const result: PackSourceRef = { source };
  if (ref !== undefined) {
    result.ref = ref;
  }
  if (subdir !== undefined) {
    const trimmed = subdir.replace(/\/+$/, "");
    if (!trimmed || trimmed.includes("\\")) {
      throw new WfError("ERR_SCHEMA", `${ctx}: "subdir" must be a safe POSIX relative path.`, 2);
    }
    const cleanSubdir = assertSafeRelativePath(trimmed);
    if (
      cleanSubdir !== trimmed ||
      cleanSubdir.split("/").some((segment) => segment.startsWith("."))
    ) {
      throw new WfError("ERR_SCHEMA", `${ctx}: "subdir" must be a canonical non-hidden path.`, 2);
    }
    result.subdir = cleanSubdir;
  }
  if (sha256 !== undefined) {
    if (!/^[a-fA-F0-9]{64}$/.test(sha256)) {
      throw new WfError("ERR_SCHEMA", `${ctx}: "sha256" must be a 64-character hex string.`, 2);
    }
    result.sha256 = sha256.toLowerCase();
  }
  return result;
}

function parsePackEntry(raw: unknown, ctx: string): PackEntrySpec {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new WfError("ERR_SCHEMA", `${ctx}: "entry" string cannot be empty.`, 2);
    }
    return trimmed;
  }
  if (isRecord(raw)) {
    const file = expectString(raw, "file", `${ctx}.entry`);
    return { file: assertSafeRelativePath(file) };
  }
  throw new WfError("ERR_SCHEMA", `${ctx}: "entry" must be a string or { file: "<path>" }.`, 2);
}

function parsePackGitignore(raw: unknown, ctx: string): PackGitignoreSpec {
  if (Array.isArray(raw)) {
    return raw.map((item, idx) => {
      if (typeof item !== "string" || item.trim().length === 0 || /[\r\n\p{Cc}]/u.test(item)) {
        throw new WfError(
          "ERR_SCHEMA",
          `${ctx}.gitignore[${idx}]: must be a single-line non-empty string.`,
          2,
        );
      }
      return item;
    });
  }
  if (isRecord(raw)) {
    const file = expectString(raw, "file", `${ctx}.gitignore`);
    return { file: assertSafeRelativePath(file) };
  }
  throw new WfError(
    "ERR_SCHEMA",
    `${ctx}: "gitignore" must be a string[] or { file: "<path>" }.`,
    2,
  );
}

export function parseYamlStrict(content: string, sourceLabel: string): Record<string, unknown> {
  if (content.length > 2 * 1024 * 1024) {
    throw new WfError("ERR_YAML_PARSE", "YAML document exceeds size limit.", 2);
  }
  let parsed: unknown;
  try {
    const document = parseDocument(content, {
      uniqueKeys: true,
      merge: false,
      strict: true,
    });
    if (document.errors.length > 0 || document.warnings.length > 0) {
      throw new Error(
        document.errors[0]?.message ?? document.warnings[0]?.message ?? "Invalid YAML",
      );
    }
    const check = (node: unknown, depth: number): boolean => {
      if (depth > 32) return false;
      if (!node || typeof node !== "object") return true;
      const item = node as {
        anchor?: unknown;
        tag?: unknown;
        type?: unknown;
        items?: unknown[];
        key?: unknown;
        value?: unknown;
      };
      if (item.anchor || item.tag || isAlias(node)) return false;
      if (
        isMap(node) &&
        !node.items.every(({ key }) => isScalar(key) && typeof key.value === "string")
      ) {
        return false;
      }
      if (Array.isArray(item.items)) return item.items.every((child) => check(child, depth + 1));
      return check(item.key, depth + 1) && check(item.value, depth + 1);
    };
    if (!check(document.contents, 0)) {
      throw new Error("Invalid YAML structure, tag, or non-string mapping key.");
    }
    parsed = document.toJS({ maxAliasCount: 0 });
  } catch (err) {
    throw new WfError(
      "ERR_YAML_PARSE",
      `Failed to parse YAML (${JSON.stringify(sourceLabel)}): ${(err as Error).message.split("\n", 1)[0]}`,
      2,
    );
  }
  if (!isRecord(parsed)) {
    throw new WfError("ERR_SCHEMA", `${sourceLabel}: root document must be a YAML mapping.`, 2);
  }
  return parsed;
}

function rejectLegacyFields(
  raw: Record<string, unknown>,
  fields: readonly string[],
  ctx: string,
  migration: string,
): void {
  const found = fields.filter((field) => Object.hasOwn(raw, field));
  if (found.length > 0) {
    throw new WfError(
      "ERR_LEGACY_SCHEMA",
      `${ctx}: legacy fields ${found.join(", ")}. ${migration}`,
      2,
    );
  }
}

export function parsePackManifest(yamlText: string, sourceLabel = "pack.yaml"): ParsedPackManifest {
  const raw = parseYamlStrict(yamlText, sourceLabel);
  const schemaVersion = raw.schema_version;
  if (schemaVersion !== 2) {
    throw new WfError(
      "ERR_SCHEMA",
      `${sourceLabel}: "schema_version" must be 2 (got ${String(schemaVersion)}).`,
      2,
    );
  }

  rejectLegacyFields(
    raw,
    ["core", "roles", "stacks_dir", "scaffold", "workspace", "task_bus", "docs_policy", "doctor"],
    sourceLabel,
    "Migrate this Pack to content_dir, scaffold_dir, config, and generators before use.",
  );
  const name = expectString(raw, "name", sourceLabel);
  if (!SLUG_RE.test(name)) {
    throw new WfError(
      "ERR_SCHEMA",
      `${sourceLabel}: "name" ("${name}") must match ^[a-z0-9][a-z0-9-]*$.`,
      2,
    );
  }
  const version = expectString(raw, "version", sourceLabel);
  if (version.length > 128 || !VERSION_RE.test(version)) {
    throw new WfError("ERR_SCHEMA", "Pack version must be a semantic version.", 2);
  }
  const description = expectString(raw, "description", sourceLabel);
  const rawLocale = optionalString(raw, "locale", sourceLabel);
  const locale: LocaleCode | undefined =
    rawLocale !== undefined ? normalizeLocale(rawLocale, `${sourceLabel}.locale`) : undefined;

  let extendsList: PackSourceRef[] | undefined;
  if (raw.extends !== undefined) {
    if (!Array.isArray(raw.extends)) {
      throw new WfError("ERR_SCHEMA", `${sourceLabel}: "extends" must be an array.`, 2);
    }
    extendsList = raw.extends.map((item, i) =>
      parsePackSourceRef(item, `${sourceLabel}.extends[${i}]`),
    );
  }

  const contentDirRaw = optionalString(raw, "content_dir", sourceLabel);
  const contentDir =
    contentDirRaw !== undefined ? assertSafeRelativePath(contentDirRaw) : undefined;

  const scaffoldDirRaw = optionalString(raw, "scaffold_dir", sourceLabel);
  const scaffoldDir =
    scaffoldDirRaw !== undefined ? assertSafeRelativePath(scaffoldDirRaw) : undefined;

  const entry = raw.entry !== undefined ? parsePackEntry(raw.entry, sourceLabel) : undefined;
  const gitignore =
    raw.gitignore !== undefined ? parsePackGitignore(raw.gitignore, sourceLabel) : undefined;

  const config = raw.config !== undefined ? parseConfigObject(raw.config, sourceLabel) : undefined;

  let generators: Record<string, Partial<GeneratorSpec>> | undefined;
  if (raw.generators !== undefined) {
    if (!isRecord(raw.generators)) {
      throw new WfError("ERR_SCHEMA", `${sourceLabel}: "generators" must be a mapping.`, 2);
    }
    const gens: Record<string, Partial<GeneratorSpec>> = Object.create(null);
    for (const [genName, genRaw] of Object.entries(raw.generators)) {
      if (!SLUG_RE.test(genName)) {
        throw new WfError(
          "ERR_SCHEMA",
          `${sourceLabel}: generator id "${genName}" must match ${SLUG_RE.source}.`,
          2,
        );
      }
      if (!isRecord(genRaw)) {
        throw new WfError(
          "ERR_SCHEMA",
          `${sourceLabel}.generators.${genName}: must be an object.`,
          2,
        );
      }
      const ctx = `${sourceLabel}.generators.${genName}`;
      const spec: Partial<GeneratorSpec> = {};
      const outputDir = optionalString(genRaw, "output_dir", ctx);
      const templatesDir = optionalString(genRaw, "templates_dir", ctx);
      if (outputDir !== undefined) spec.output_dir = projectControlSafePath(outputDir);
      if (templatesDir !== undefined) spec.templates_dir = assertSafeRelativePath(templatesDir);
      if (genRaw.default_vars !== undefined) {
        if (!isRecord(genRaw.default_vars)) {
          throw new WfError("ERR_SCHEMA", `${ctx}.default_vars: must be a mapping.`, 2);
        }
        const vars: Record<string, TemplateVarValue> = Object.create(null);
        for (const [k, v] of Object.entries(genRaw.default_vars)) {
          if (!TEMPLATE_VAR_KEY_RE.test(k)) {
            throw new WfError(
              "ERR_SCHEMA",
              `${ctx}.default_vars.${k}: key must match ${TEMPLATE_VAR_KEY_RE.source}.`,
              2,
            );
          }
          if (
            typeof v !== "string" &&
            typeof v !== "boolean" &&
            !(typeof v === "number" && Number.isFinite(v))
          ) {
            throw new WfError(
              "ERR_SCHEMA",
              `${ctx}.default_vars.${k}: value must be string, boolean, or finite number.`,
              2,
            );
          }
          vars[k] = v;
        }
        spec.default_vars = vars;
      }
      gens[genName] = spec;
    }
    generators = gens;
  }

  const manifest: ParsedPackManifest = {
    schema_version: 2,
    name,
    version,
    description,
  };
  if (locale !== undefined) manifest.locale = locale;
  if (extendsList !== undefined) manifest.extends = extendsList;
  if (contentDir !== undefined) manifest.content_dir = contentDir;
  if (scaffoldDir !== undefined) manifest.scaffold_dir = scaffoldDir;
  if (entry !== undefined) manifest.entry = entry;
  if (gitignore !== undefined) manifest.gitignore = gitignore;
  if (config !== undefined) manifest.config = config;
  if (generators !== undefined) manifest.generators = generators;
  return manifest;
}

export function validateMergedManifest(
  manifest: ParsedPackManifest,
): asserts manifest is PackManifest {
  const contentDir = resolveContentDir(manifest);
  if (
    isPackMetadataPath(contentDir) ||
    contentDir.split("/").some((segment) => segment.startsWith("."))
  ) {
    throw new WfError(
      "ERR_SCHEMA",
      `content_dir ("${contentDir}") cannot contain dot segments.`,
      2,
    );
  }
  if (manifest.scaffold_dir !== undefined) {
    const scaffold = manifest.scaffold_dir;
    if (isPackMetadataPath(scaffold) || portablePathKey(scaffold) === "pack.yaml") {
      throw new WfError(
        "ERR_SCHEMA",
        "scaffold_dir cannot reference Pack or repository metadata.",
        2,
      );
    }
    const contentKey = portablePathKey(contentDir);
    const scaffoldKey = portablePathKey(manifest.scaffold_dir);
    if (
      contentKey === scaffoldKey ||
      contentKey.startsWith(`${scaffoldKey}/`) ||
      scaffoldKey.startsWith(`${contentKey}/`)
    ) {
      throw new WfError(
        "ERR_SCHEMA",
        `content_dir ("${contentDir}") and scaffold_dir ("${manifest.scaffold_dir}") cannot overlap.`,
        2,
      );
    }
  }
  if (manifest.generators !== undefined) {
    for (const [genName, gen] of Object.entries(manifest.generators)) {
      if (!gen.output_dir) {
        throw new WfError(
          "ERR_SCHEMA",
          `Pack "${manifest.name}": generators.${genName}.output_dir is required.`,
          2,
        );
      }
      if (gen.templates_dir?.split("/").some((segment) => segment.startsWith("."))) {
        throw new WfError(
          "ERR_SCHEMA",
          `Pack "${manifest.name}": generators.${genName}.templates_dir cannot contain dot segments.`,
          2,
        );
      }
    }
  }
}

export function parseProjectConfig(baseYaml: string, localYaml?: string): ProjectConfig {
  const base = parseYamlStrict(baseYaml, ".ai-project.yaml");
  const local =
    localYaml !== undefined ? parseYamlStrict(localYaml, ".ai-project.local.yaml") : undefined;

  const schemaVersion = base.schema_version;
  if (local?.schema_version !== undefined && local.schema_version !== 2) {
    throw new WfError(
      "ERR_SCHEMA",
      '.ai-project.local.yaml: "schema_version" must be 2 if specified.',
      2,
    );
  }
  if (schemaVersion !== 2) {
    throw new WfError(
      "ERR_SCHEMA",
      `.ai-project.yaml: "schema_version" must be 2 (got ${String(schemaVersion)}).`,
      2,
    );
  }

  const migration = 'Move project-specific values into "config" before using this project.';
  rejectLegacyFields(base, ["stacks", "roster"], ".ai-project.yaml", migration);
  if (local) rejectLegacyFields(local, ["stacks", "roster"], ".ai-project.local.yaml", migration);

  let workflowEnabled = true;
  if (base.workflow_enabled !== undefined) {
    if (typeof base.workflow_enabled !== "boolean") {
      throw new WfError("ERR_SCHEMA", `.ai-project.yaml: "workflow_enabled" must be a boolean.`, 2);
    }
    workflowEnabled = base.workflow_enabled;
  }
  if (local?.workflow_enabled !== undefined) {
    if (typeof local.workflow_enabled !== "boolean") {
      throw new WfError(
        "ERR_SCHEMA",
        `.ai-project.local.yaml: "workflow_enabled" must be a boolean.`,
        2,
      );
    }
    workflowEnabled = local.workflow_enabled;
  }

  const basePackSource = parsePackSourceRef(base.pack, ".ai-project.yaml.pack");
  const packSource =
    local?.pack !== undefined
      ? parsePackSourceRef(local.pack, ".ai-project.local.yaml.pack")
      : basePackSource;

  const baseLocaleRaw = optionalString(base, "locale", ".ai-project.yaml");
  const localLocaleRaw =
    local !== undefined ? optionalString(local, "locale", ".ai-project.local.yaml") : undefined;
  const baseLocale =
    baseLocaleRaw === undefined
      ? undefined
      : normalizeLocale(baseLocaleRaw, ".ai-project.yaml.locale");
  const locale: LocaleCode | undefined =
    localLocaleRaw === undefined
      ? baseLocale
      : normalizeLocale(localLocaleRaw, ".ai-project.local.yaml.locale");

  const baseConfig = parseConfigObject(base.config, ".ai-project.yaml");
  const localConfig =
    local?.config !== undefined
      ? parseConfigObject(local.config, ".ai-project.local.yaml")
      : undefined;
  const config = deepMergeConfig(baseConfig, localConfig);

  const result: ProjectConfig = {
    schema_version: 2,
    workflow_enabled: workflowEnabled,
    pack: packSource,
    config,
  };
  if (locale !== undefined) {
    result.locale = locale;
  }
  return result;
}

export function serializeYaml(data: unknown): string {
  return stringify(data, { lineWidth: 100 });
}

export function expectStringArray(
  obj: Record<string, unknown>,
  key: string,
  ctx: string,
): string[] {
  const val = obj[key];
  if (!Array.isArray(val)) {
    throw new WfError("ERR_SCHEMA", `${ctx}: "${key}" must be an array of strings.`, 2);
  }
  return val.map((item, idx) => {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new WfError("ERR_SCHEMA", `${ctx}: "${key}[${idx}]" must be a non-empty string.`, 2);
    }
    return item.trim();
  });
}
