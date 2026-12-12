import { WfError } from "./types.js";

export const DEFAULT_LOCALE = "zh" as const;
export const SUPPORTED_LOCALES = ["zh"] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

export interface WorkflowMessages {
  defaultAgentsEntry: (packName: string, packVersion: string) => string;
  agentsDefaultHeader: (projectName: string) => string;
  gitignoreHeader: string;
  projectConfigHeader: string;
}

const ZH_MESSAGES: WorkflowMessages = {
  defaultAgentsEntry: (packName, packVersion) =>
    `> **AI Workflow（${packName} v${packVersion}）**：详见 \`.ai-workflow/\`。`,
  agentsDefaultHeader: (projectName) =>
    `# ${projectName} Agent 工程约定\n\n> 本文件记录本项目的目录结构、真实构建/测试命令与业务专属约定。`,
  gitignoreHeader: "# AI_Workflow 受管忽略项（由 wf sync 自动维护）",
  projectConfigHeader: "# AI_Workflow 项目配置（入 Git；本机个人覆写请放 .ai-project.local.yaml）",
};

const DICTIONARIES: Record<SupportedLocale, WorkflowMessages> = {
  zh: ZH_MESSAGES,
};

export function normalizeLocale(raw: string, ctx = "locale"): SupportedLocale {
  const lower = raw.trim().toLowerCase();
  if (lower === "zh" || lower === "zh-cn" || lower === "zh_cn") {
    return "zh";
  }
  throw new WfError(
    "ERR_UNSUPPORTED_LOCALE",
    `${ctx}: unsupported locale "${raw}". Supported locales: ${SUPPORTED_LOCALES.join(", ")}.`,
    2,
  );
}

export function resolveLocale(
  projectLocale?: SupportedLocale,
  packLocale?: SupportedLocale,
): SupportedLocale {
  return projectLocale ?? packLocale ?? DEFAULT_LOCALE;
}

export function getMessages(locale: SupportedLocale = DEFAULT_LOCALE): WorkflowMessages {
  return DICTIONARIES[locale];
}
