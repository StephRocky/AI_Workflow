# AI_Workflow (`wf`)

把你和团队的 AI 协作规范（提示词、规则文档、任务模板）打包成独立的 **工作流包（Pack）**，像装依赖一样一键装进任意项目里——**多项目复用、统一升级不冲突、支持项目与个人微调、用完还能一键干净卸载。**

> **核心理念**：`wf` 只负责帮你“安装、同步、检查、卸载”工作流，不规定你的工作流该长什么样。软件开发、写作、视频脚本、资料调研……你想怎么设计流程，全由你的 Pack 决定。

## 它能帮你做什么

- **一套规范，多个项目复用**
  不再到处复制粘贴 `AGENTS.md` 或提示词文件夹。把规则放进一个 Pack（支持本地目录、私有/公开 Git 仓库、Git 子目录、npm 包或离线 `.tgz` 压缩包），在任意项目运行一行 `wf init` 就能接入。
- **团队统一升级，同时保留项目与个人微调**
  - **统一来源**：每个项目在 `.ai-project.yaml` 中指定一个 Pack 来源，团队设置和个人设置基于这同一份 Pack。
  - **母版升级**：更新 Pack 后，各项目跑一次 `wf sync` 即可同步最新规则，不用手动解合并冲突。
  - **项目定制**：想给某个项目补充专属约定？写进 `.ai-project.yaml` 或 `.ai-overrides/`（随项目提交到 Git）。
  - **个人偏好**：想加一点只属于自己的习惯或配置？写进 `.ai-project.local.yaml` 或 `.ai-overrides.local/`（自动写入 `.gitignore`，不会影响队友）。
- **无侵入接入，不破坏项目原有文件**
  只在项目根目录的 `AGENTS.md` 和 `.gitignore` 中维护一小段带起止标记的受管区域，你原本写的内容原封不动保留；同步后的工作流文件集中在 `.ai-workflow/` 目录里，不会把项目根目录弄乱。
- **按模板一键新建任务或文档目录**
  如果你的 Pack 定义了模板生成器（例如新建需求任务单、ADR 技术决策文档），运行 `wf new <类型> <名称>` 就能自动替换变量并生成整套目录和文件。
- **随时体检，随时干净卸载**
  - 运行 `wf doctor` 检查工作流文件是否过期、被误改或配置失效。
  - 不想继续使用时，运行 `wf uninstall` 即可移除工作流并还原 `AGENTS.md` / `.gitignore`，你的业务代码和文档不会被删除。
- **零预设创建自己的 Pack**
  运行 `wf pack init` 生成一份干净的 `pack.yaml` 清单。你可以完全按自己的方式组织内容，再用 `wf pack validate` 校验、`wf pack bundle` 打成离线包分享给别人。

## 快速上手

需要 **Node.js `>= 20.0.0`**。

### 1. 安装命令行工具

```bash
npm install -g @stephenrocky/ai-workflow@alpha
```

### 2. 在项目里装入并使用工作流

```bash
# 从本地目录、Git 仓库或压缩包安装工作流到当前项目
wf init . \
  --pack git+https://github.com/<owner>/<pack-repo>.git \
  --ref <branch-or-tag> \
  --subdir packs/<pack-name>

# 同步最新工作流（Pack 更新或修改本地配置后运行）
wf sync

# 检查当前项目的工作流状态是否健康
wf doctor

# 按 Pack 提供的模板新建目录（wf task 等价于 wf new task）
wf new task feat-demo --title "示例需求" --var LEVEL=M
wf task feat-demo --title "示例需求"
```

### 3. 从项目中卸载工作流

```bash
# 先预览会清理哪些文件（不实际修改磁盘）
wf uninstall --dry-run

# 卸载工作流（默认保留 .ai-overrides* 和业务文档）
wf uninstall

# 彻底卸载（连同 .ai-overrides* 一起清理）
wf uninstall --purge
```

### 4. 从零创建自己的 Pack

```bash
# 在 ./my-pack 生成一份仅含 4 个必填字段的干净 pack.yaml
wf pack init ./my-pack --name my-pack

# 往 ./my-pack/content/ 放入你的规则文档，或按需在 pack.yaml 中配置入口/模板
# 检查 Pack 配置是否合法
wf pack validate ./my-pack

# 需要离线分发时，打包成带 SHA-256 校验值的 .tgz 文件
wf pack bundle ./my-pack
```

## 常用命令速查

| 命令 | 作用 |
| :--- | :--- |
| `wf init [dir] --pack <source>` | 为项目接入指定 Pack，生成 `.ai-project.yaml` 并完成首次同步 |
| `wf sync [dir]` | 重新拉取并合并 Pack、项目配置与个人微调，更新 `.ai-workflow/` |
| `wf doctor [dir]` | 检查项目配置、工作流文件与受管区块是否完好 |
| `wf new <generator> <id> [dir]` | 使用 Pack 定义的模板生成器创建新目录与文件 |
| `wf task <id> [dir]` | `wf new task <id>` 的快捷方式 |
| `wf uninstall [dir]` | 从项目卸载工作流（支持 `--dry-run` 预览、`--purge` 彻底清理） |
| `wf pack init <dir>` | 创建一份最简 `pack.yaml` 清单，开始编写自己的 Pack |
| `wf pack validate <dir>` | 校验 Pack 清单与文件引用是否正确 |
| `wf pack bundle <dir>` | 将 Pack 打成可离线分发的 `.tgz` 压缩包 |

> 所有命令都支持 `--json` 参数，方便接入脚本或自动化流程。

## 延伸阅读

- [使用与配置指南](HOW_TO_USE.md)：查看 `pack.yaml`、`.ai-project.yaml` 的全部字段说明与支持来源协议（`file:`、`git+https://`、`git+ssh://`、`tgz:`、`npm:`）。
- [官方示范 Pack](packs/starter/pack.yaml)：一份带完整注释的示例 Pack，展示入口、脚手架、配置和模板生成器的写法。

## 本地开发

仓库开发使用 Node.js `>= 22.13` 与 `pnpm@11.18.0`。

```bash
pnpm install
pnpm run check
```
