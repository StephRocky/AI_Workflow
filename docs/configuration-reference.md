# AI_Workflow 配置项与缺省值完全参考手册

> **核心设计原则**：引擎只管理工作流（多源继承、1:1 投影、四层覆写、入口/忽略块注入、脚手架、命名生成器、完整性锁验），**绝不定义任何工作流业务概念**（岗位、排班、事件总线、归档目录、人类文档结构均由各 Pack 自行定义）。

---

## 一、四层继承与配置合并优先级

从低到高依次叠加，高层覆写低层，升级母版零合并冲突：

1. **Layer 1 — 母版 Pack**（`pack.yaml` + `content_dir/`）
2. **Layer 2 — 派生 Pack**（`extends` 链，可多层）
3. **Layer 3 — 项目配置与叠加层**（`.ai-project.yaml` + `.ai-overrides/`，提交入 Git）
4. **Layer 4 — 本机个人配置与叠加层**（`.ai-project.local.yaml` + `.ai-overrides.local/`，进 `.gitignore`）

最终编译产物原子投影到受管目录 `.ai-workflow/`（含 `.lock.json`，且合并后的 `config` 非空时生成 `.ai-workflow/config.yaml`）。支持 POSIX 权限的系统将投影根目录限制为仅所有者可访问。团队 Pack 提供项目根目录的脚手架、`AGENTS.md` 入口和 `.gitignore` 规则。个人 Pack 仅用于本地投影和模板生成，执行 `wf sync` 或 `wf doctor` 时仍需能解析团队 Pack。

---

## 二、`pack.yaml` 全部配置项与缺省值

| 配置项 | 类型 | 必填 | 缺省值 | 说明与继承行为 |
| :--- | :--- | :---: | :--- | :--- |
| `schema_version` | `2` | 是 | 无 | 协议版本号，当前固定为 `2` |
| `name` | `string` | 是 | 无 | Pack 唯一标识（匹配 `^[a-z0-9][a-z0-9-]*$`） |
| `version` | `string` | 是 | 无 | 语义化版本号（SemVer，支持预发布如 `2.1.0-alpha.1`） |
| `description` | `string` | 是 | 无 | Pack 一句话简介 |
| `locale` | `"zh"` | 否 | `"zh"` | 引擎默认注释与兜底文案语言（子 Pack 覆盖父 Pack） |
| `extends` | `PackSourceRef[]` | 否 | `[]` | 继承的父 Pack 列表，按声明顺序依次合并 |
| `content_dir` | `string` | 否 | `"content"` | Pack 内 1:1 投影到 `.ai-workflow/` 的目录。省略时允许空投影，有 `content/` 文件则自动投影。显式声明的目录须有可读文件，禁止含 `.` 段、与 `scaffold_dir` 重叠或占用引擎保留名 `.lock.json` / `config.yaml` |
| `scaffold_dir` | `string` | 否 | `undefined`（未启用） | `wf init` 时 1:1 落盘到项目根目录的脚手架目录；已有文件自动跳过；`.tmpl` 文件渲染 `{{PROJECT_NAME}}` / `{{DATE}}` 并去后缀；禁止写入受保护控制路径 |
| `entry` | `string \| { file: string }` | 否 | 1 行中性入口提示 | 注入项目根 `AGENTS.md` 受管区块的内容（`<!-- AI-WORKFLOW:START --> ... <!-- AI-WORKFLOW:END -->`）；严禁包含受管标记本身 |
| `gitignore` | `string[] \| { file: string }` | 否 | `[]` | 追加进项目 `.gitignore` 受管区块的规则（引擎始终自动附加 5 条引擎控制面忽略项：`.ai-workflow/`、`.ai-workflow.lock`、`.ai-workflow.__txn-*/`、`.ai-project.local.yaml`、`.ai-overrides.local/`） |
| `config` | `Record<string, ConfigValue>` | 否 | `{}` | 任意自由键值默认配置（支持嵌套对象/数组/标量/`null`，禁止 `__proto__`/`constructor`/`prototype`，最大深度 16）；四层深度合并后若非空则输出到 `.ai-workflow/config.yaml` |
| `generators` | `Record<string, GeneratorSpec>` | 否 | `{}` | 命名模板生成器映射（键匹配 `^[a-z0-9][a-z0-9-]*$`），通过 `wf new <name> <id>` 实例化；按生成器名深度合并 |

### `generators.<name>` 子配置项

| 配置项 | 类型 | 必填 | 缺省值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `output_dir` | `string` | 是 | 无 | 输出根目录（禁止控制路径与 `.` 段），最终原子创建 `<output_dir>/<id>/` |
| `templates_dir` | `string` | 否 | `undefined`（生成默认 `README.md`） | 模板目录（**相对于 `.ai-workflow/`**，自动生效 Layer 3/4 叠加层修改） |
| `default_vars` | `Record<string, string \| number \| boolean>` | 否 | `{}` | 模板默认标量变量（键匹配 `^[A-Z][A-Z0-9_]*$`，可被 `--var key=val` 覆盖） |

> **内置生成器变量**：`{{ID}}`、`{{TITLE}}`、`{{DATE}}`、`{{GENERATOR}}`（另兼容 `{{TASK_ID}}`、`{{TASK_TITLE}}`）。YAML 模板按标量上下文安全渲染（保留数字/布尔类型，防止注入）；非 UTF-8 二进制模板逐字节原样复制。

---

## 三、`.ai-project.yaml` 与 `.ai-project.local.yaml` 全部配置项与缺省值

| 配置项 | 类型 | 必填（项目文件） | 缺省值 | `.ai-project.local.yaml` 可覆写 | 说明 |
| :--- | :--- | :---: | :--- | :---: | :--- |
| `schema_version` | `2` | 是 | 无 | 否（本地文件可省略） | 协议版本号，固定为 `2` |
| `workflow_enabled` | `boolean` | 否 | `true` | 是 | 设为 `false` 时 `wf doctor` 返回禁用提示，`wf sync` 和生成命令拒绝执行 |
| `locale` | `"zh"` | 否 | 继承 Pack（兜底 `"zh"`） | 是 | 覆盖引擎注释与兜底文案语言 |
| `pack` | `string \| PackSourceRef` | 是 | 无 | 是 | 继承的 Pack 来源（支持局部切换为本机调试目录） |
| `config` | `Record<string, ConfigValue>` | 否 | `{}` | 是（深度合并） | 任意项目/个人配置，与 Pack 默认 `config` 合并输出至 `.ai-workflow/config.yaml` |

### `PackSourceRef` 源协议配置项

| 字段 | 类型 | 必填 | 缺省值 | 适用协议 | 说明 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `source` | `string` | 是 | 无 | 全部 | `file:<path>`、`git+https://...[#ref]`、`git+ssh://...[#ref]`、`git+file://...[#ref]`、`tgz:<path>`、`npm:<pkg>` |
| `ref` | `string` | 否 | `HEAD` | 仅 Git | 字面分支、Tag（支持带 `/` 如 `software-dev/v2.1.0-alpha.1`）或 Commit SHA |
| `subdir` | `string` | 否 | 仓库根目录 | 仅 Git | Pack Monorepo 内的规范相对子目录路径（如 `packs/software-dev`，确定性子树归档且防软链伪装） |
| `sha256` | `string` (64 hex) | 否 | 无 | Git / `tgz:` | 归档压缩包 SHA-256 完整性校验摘要 |

---

## 四、四层文件叠加与保留路径规则

- **叠加目录**：`.ai-overrides/`（入 Git，Layer 3）与 `.ai-overrides.local/`（进 `.gitignore`，Layer 4），相对路径与 `.ai-workflow/` 一一对应。
- **覆写与追加**：同层先执行同名原路径覆写，再执行 `*.append.md` 无冲突追加到同名 `.md` 末尾（两端均须为合法 UTF-8 文本）。
- **引擎保留路径**（不可被 `content_dir` 或叠加层占用）：`.ai-workflow/.lock.json`、`.ai-workflow/config.yaml`。
- **受保护项目控制路径**（不可被 `scaffold_dir` 或 `generators.*.output_dir` 覆盖）：`AGENTS.md`、`.gitignore`、`.ai-project.yaml`、`.ai-project.local.yaml`、`.ai-workflow*`、`.ai-overrides*`、`.git`。

---

## 五、CLI 命令速查

| 命令 | 说明 |
| :--- | :--- |
| `wf init [dir] --pack <source> [--ref <ref>] [--subdir <path>] [--sha256 <digest>] [--force] [--json]` | 写入 `.ai-project.yaml`、1:1 落盘 `scaffold_dir`、注入受管区块并执行首次投影 |
| `wf sync [dir] [--json]` | 解析四层继承链与配置，核验 `.ai-workflow/` 并按需原子重建。投影通过核验时保留 `.lock.json` 和原同步时间 |
| `wf uninstall [dir] [--purge] [--dry-run] [--json]` | 卸载项目中的工作流并支持失败回滚。移除受管 `.ai-workflow/`、`.ai-project*.yaml` 和 `AGENTS.md` / `.gitignore` 的受管内容。默认保留 `.ai-overrides*`、`.ai-overrides.local/` 的受管 Git 忽略规则和业务/脚手架文件。`--purge` 一并移除叠加目录及其受管忽略规则，`--dry-run` 仅预览变更。 |
| `wf new <generator> <id> [dir] [--title <title>] [--var key=val ...] [--json]` | 按 Pack 声明的命名生成器实例化目录 |
| `wf task <id> [dir] [--title <title>] [--var key=val ...] [--json]` | `wf new task <id>` 的快捷别名 |
| `wf doctor [dir] [--json]` | 纯基建巡检：核验配置、继承链、`.lock.json` 与 `.ai-workflow/` 零漂移、受管区块完好与路径安全 |
| `wf pack init <dir> [--name <name>] [--description <text>] [--extends <source>] [--json]` | 仅生成 `pack.yaml`，写入协议必填的 `schema_version`、`name`、`version`、`description`，以及显式传入的 `extends` |
| `wf pack validate <dir> [--json]` | 校验 Pack Schema、文件引用、投影碰撞与受管区块合法性 |
| `wf pack bundle <dir> [--out <file.tgz>] [--json]` | 将合并后的清单、`content_dir`、`scaffold_dir` 及显式引用的入口和忽略规则文件打包为自包含、确定性 `.tgz` 并输出 SHA-256 |

## 六、Git 忽略优先级和旧版迁移

- `wf sync` 将 `.gitignore` 受管区块放在文件末尾。Pack 规则保留声明顺序，五条项目根目录控制路径规则最后生效。已跟踪文件仍由 Git 索引管理。
- 早期 v2 Pack 使用的 `workspace`、`roles` 等旧版顶层字段，以及项目旧版顶层 `stacks`、`roster`，会收到迁移错误。更新 Pack 清单，并将项目自定义值存入 `config` 后再同步。
- 如果 `.ai-workflow/` 缺少可识别的工作流锁，`wf sync` 会保留现有目录。可先备份并移开旧目录，再重新同步。
