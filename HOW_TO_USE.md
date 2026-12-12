# AI_Workflow 配置说明

- **做工作流包（Pack）的人**，只需要维护一个 `pack.yaml` 清单和你的规则/模板文件夹。
- **在项目里用工作流的人**，只需要维护项目里的 `.ai-project.yaml`（团队共享）或 `.ai-project.local.yaml`（仅自己电脑生效）。

## 一、配置是怎么叠加的？（为什么升级不冲突）

每次在项目里运行 `wf sync`，工具会按下面 **从上到下** 的顺序，把规则和配置自动合并，最后放进项目的 `.ai-workflow/` 文件夹里。**越靠后，优先级越高**：

1. **基础工作流包（母版 Pack）**：团队或你自己维护的通用规则。
2. **扩展工作流包（子 Pack，可选）**：在基础包之上通过 `extends` 继承并微调出来的版本（例如“公司通用版 → 市场部专用版”）。
3. **当前项目配置（提交到 Git，全队共享）**：`.ai-project.yaml` 和 `.ai-overrides/` 文件夹。
4. **个人本地配置（自动进 `.gitignore`，只对自己生效）**：`.ai-project.local.yaml` 和 `.ai-overrides.local/` 文件夹。

> **为什么升级母版不会覆盖你的修改？**
> 因为 `.ai-workflow/` 只是工具自动生成的最终结果文件夹，**不要直接手动改里面的文件**。把项目专属的修改写在 `.ai-overrides/`，个人习惯写在 `.ai-overrides.local/`，以后母版更新了，直接运行 `wf sync` 就能自动合并，不会有冲突。

## 二、编写工作流包：`pack.yaml`

运行 `wf pack init ./my-pack` 后，工具只会生成一份包含 **4 个必填项** 的最简 `pack.yaml`：

```yaml
schema_version: 2
name: "my-pack"
version: "0.1.0"
description: "Custom AI workflow pack."
```

除了这 4 项必填外，其他功能全部按需添加，不用就不写。

### 1. `pack.yaml` 全部字段一览

| 字段名 | 必填 | 默认值 | 它是干嘛的？ |
| :--- | :---: | :--- | :--- |
| `schema_version` | 是 | 无 | 配置格式版本号，目前固定填 `2`。 |
| `name` | 是 | 无 | Pack 的唯一名字，只能用小写字母、数字和短横线（如 `video-pack`）。 |
| `version` | 是 | 无 | 版本号，按 `大版本.小版本.修订号` 填写（如 `1.0.0`、`2.1.0-alpha.1`）。 |
| `description` | 是 | 无 | 一句话介绍这个工作流是做什么的。 |
| `locale` | 否 | `"zh"` | 工具自动生成提示语的语言，目前支持 `"zh"`。 |
| `extends` | 否 | `[]` | 继承其他 Pack。填一个列表，按顺序合并，当前 Pack 的内容会覆盖父 Pack。 |
| `content_dir` | 否 | `"content"` | 存放工作流规则文档、模板的文件夹。不填时默认读取 `content/`（没有文件也不报错）；如果显式填了自定义文件夹名，则该文件夹里必须有文件。里面的内容会原样同步到项目的 `.ai-workflow/`。 |
| `scaffold_dir` | 否 | 不启用 | 首次 `wf init` 时，自动复制到项目根目录的初始文件夹（例如自动建好 `drafts/`、`notes/` 等目录）。项目里已经存在的同名文件不会被覆盖；以 `.tmpl` 结尾的文件会自动替换 `{{PROJECT_NAME}}`（项目名）和 `{{DATE}}`（当天日期），并去掉 `.tmpl` 后缀。 |
| `entry` | 否 | 一行默认提示 | 写进项目根目录 `AGENTS.md` 里的引导语（让 AI 一打开项目就知道先读哪些规则）。可以直接写一段文字，也可以引用文件：`entry: { file: "entry.md" }`。 |
| `gitignore` | 否 | `[]` | 自动追加到项目 `.gitignore` 的忽略规则列表（比如忽略本地草稿目录）。可以写列表，也可以引用文件：`gitignore: { file: "gitignore.txt" }`。工具本身还会自动加上 5 条内部忽略规则。 |
| `config` | 否 | `{}` | 自由定义的默认配置，你想放什么键值对都可以（例如默认风格、角色分工、字数目标）。只要合并后不为空，工具会自动生成 `.ai-workflow/config.yaml` 给 AI 或脚本读取。 |
| `generators` | 否 | `{}` | 自定义“一键新建目录”的模板生成器，配合 `wf new` 命令使用（下面有例子）。 |

### 2. 一键新建目录：`generators` 怎么配？

如果你经常需要按固定格式新建文件夹——比如写公众号时每次新建一篇选题、做视频时新建一集脚本、写代码时新建一个需求任务单——可以配一个 `generators`：

```yaml
generators:
  article:                          # 生成器名字，对应命令：wf new article <编号>
    output_dir: "drafts"            # [必填] 生成到项目的哪个目录下（最终生成 drafts/<编号>/）
    templates_dir: "templates/post" # [可选] 模板所在目录（相对于 .ai-workflow/）；不填则只生成一个默认 README.md
    default_vars:                   # [可选] 模板里的默认变量（只支持大写字母、数字、下划线）
      PLATFORM: "公众号"
      STATUS: "草稿"
```

配好之后，在项目里运行：

```bash
wf new article ep-01 --title "第一篇专栏" --var STATUS=待审
```

生成前，`wf new` 和 `wf task` 会检查当前 Pack、配置和覆盖层是否与 `.ai-workflow/` 的同步快照一致。更新后先运行 `wf sync`，再生成目录。

工具会把模板复制到 `drafts/ep-01/` 并替换占位符。

- **内置变量**（不用配就能直接用）：`{{ID}}`（编号）、`{{TITLE}}`（标题）、`{{DATE}}`（今天日期）、`{{GENERATOR}}`（生成器名）；同时兼容旧写法 `{{TASK_ID}}`、`{{TASK_TITLE}}`。
- **自定义变量**：写在 `default_vars` 里，也可以在命令行用 `--var 变量名=值` 临时覆盖。编号由命令的位置参数决定，标题由 `--title` 决定，省略时使用编号。`--var` 只接受自定义变量名。
- **非文本文件**：模板里的图片等二进制文件会原样复制，不会损坏。
- **快捷别名**：如果你把生成器命名为 `task`，那么 `wf task 001` 等价于 `wf new task 001`。

## 三、在项目里接入和微调：`.ai-project.yaml`

当你运行 `wf init . --pack ...` 后，工具会在项目根目录创建 `.ai-project.yaml`：

```yaml
schema_version: 2
pack:
  source: "git+https://github.com/<owner>/<pack-repo>.git"
  ref: "v1.0.0"
  subdir: "packs/writing"
config:
  tone: "轻松易懂"
```

每个项目在 `.ai-project.yaml` 中指定一个 Pack 来源。投影内容、模板生成器以及 `AGENTS.md` 和 `.gitignore` 的受管规则都基于这同一份 Pack。

团队设置写在 `.ai-project.yaml` 的 `config` 下，个人设置写在 `.ai-project.local.yaml` 的 `config` 下。工具先合并 Pack 和团队设置，再叠加个人设置。

工具会忽略 `.ai-project.local.yaml` 中的顶层 `pack` 和 `workflow_enabled`。更换 Pack 来源或设置工作流开关时，编辑 `.ai-project.yaml`。

### 1. 项目配置文件字段一览

| 字段名 | 项目文件必填 | 默认值 | 本地文件可覆盖 | 说明 |
| :--- | :---: | :--- | :---: | :--- |
| `schema_version` | 是 | 无 | 否（本地文件可不写） | 固定填 `2`。 |
| `pack` | 是 | 无 | 否 | 项目统一的 Pack 来源，可以直接写字符串地址，也可以写成带参数的对象。 |
| `workflow_enabled` | 否 | `true` | 否 | 设为 `false` 可临时停用当前项目的工作流（`wf sync` 和 `wf new` 会提示已停用并停止执行）。 |
| `locale` | 否 | 跟随 Pack | 是 | 覆盖提示语语言，目前支持 `"zh"`。 |
| `config` | 否 | `{}` | 是（自动合并） | 项目级或个人级的自定义配置，会和 Pack 的默认 `config` 合并后写入 `.ai-workflow/config.yaml`。 |

### 2. `pack` 支持哪些来源地址？

`pack` 既可以直接写一行地址，也可以写成对象格式来指定分支、子目录或文件校验码：

- **本地文件夹**：`file:./my-pack`（适合本机开发和调试 Pack）
- **Git 仓库（HTTPS / SSH）**：`git+https://github.com/<owner>/<repo>.git` 或 `git+ssh://<host>/<owner>/<repo>.git`（可在末尾加 `#分支或标签`）
- **离线压缩包**：`tgz:./my-pack-1.0.0.tgz`（由 `wf pack bundle` 打出来的包）
- **npm 包**：`npm:@scope/my-pack`

写成对象时可用的字段：

| 字段名 | 必填 | 适用来源 | 说明 |
| :--- | :---: | :--- | :--- |
| `source` | 是 | 全部 | 上面列出的任意来源地址。 |
| `ref` | 否 | Git | 指定分支、标签或提交 ID。URL 的 `#ref` 和独立 `ref` 字段只能选一种，`wf init --ref` 也遵守此规则。两者都省略时使用仓库默认分支。 |
| `subdir` | 否 | Git | 如果一个 Git 仓库里放了多个 Pack，用它指定子目录路径（例如 `packs/writing`）。 |
| `sha256` | 否 | Git / `tgz:` | 64 位 SHA-256 校验码，用来确认下载或离线拿到的包没有被篡改。 |

## 四、给单个项目微调文件：`.ai-overrides/`

有时候母版工作流 95% 都很好用，你只想在这个项目里改一两句话，不需要把整个 Pack 复制一份出来改。直接在项目里建一个 `.ai-overrides/` 文件夹（个人专用则建 `.ai-overrides.local/`），按 `.ai-workflow/` 里相同的相对路径放文件即可：

- **整篇替换**：放入同名文件。例如 `.ai-overrides/rules.md` 会直接替换掉母版里的 `rules.md`。
- **只在末尾追加（推荐）**：在 `.md` 文件名里加上 `.append`。例如 `.ai-overrides/rules.append.md` 会把你的几条补充规则自动拼到母版 `rules.md` 的末尾。以后母版更新了 `rules.md`，你的补充条款依然保留。

> **不能占用的系统文件/目录名**：
> - Pack 的内容目录和叠加层里，不能占用 `.ai-workflow/.lock.json` 和 `.ai-workflow/config.yaml`（这两个由工具自动生成）。
> - `scaffold_dir` 和 `generators` 的输出目录不能写到项目的关键控制路径：`AGENTS.md`、`.gitignore`、`.ai-project.yaml`、`.ai-project.local.yaml`、`.ai-workflow*`、`.ai-overrides*`、`.git`。

## 五、常用命令与注意事项

| 命令 | 作用 |
| :--- | :--- |
| `wf init [dir] --pack <来源>` | 在项目里接入指定 Pack，写入 `.ai-project.yaml`、复制初始目录并完成首次同步 |
| `wf sync [dir]` | 重新拉取并合并 Pack 与项目/个人微调，更新 `.ai-workflow/` |
| `wf doctor [dir]` | 检查配置是否合法、`.ai-workflow/` 有没有被意外改坏、`AGENTS.md` / `.gitignore` 区块是否完整 |
| `wf new <生成器> <编号> [dir]` | 按 Pack 的模板一键新建目录（支持 `--title` 和 `--var 键=值`） |
| `wf task <编号> [dir]` | `wf new task <编号>` 的快捷方式 |
| `wf uninstall [dir]` | 卸载当前项目的工作流并清理受管区块（默认保留 `.ai-overrides*` 和业务文件；加 `--dry-run` 仅预览，加 `--purge` 连叠加层一起删除） |
| `wf pack init <dir>` | 生成一份只有 4 个必填字段的干净 `pack.yaml` |
| `wf pack validate <dir>` | 检查自己写的 Pack 配置有没有语法错误或路径冲突 |
| `wf pack bundle <dir>` | 把 Pack 打包成可离线发送的 `.tgz` 压缩包，并输出 SHA-256 校验码 |

> 所有命令都支持 `--json` 参数，方便脚本读取结果。

### 常见小提示
- **`.gitignore` 的规则顺序**：`wf sync` 会把受管忽略块放在项目 `.gitignore` 的末尾，并始终确保 5 条内部忽略规则（`.ai-workflow/`、`.ai-workflow.lock`、`.ai-workflow.__txn-*/`、`.ai-project.local.yaml`、`.ai-overrides.local/`）生效。
- **遇到未知的 `.ai-workflow/` 目录**：如果项目里原本就有一个不是由 `wf` 创建的 `.ai-workflow/` 文件夹（里面没有 `.lock.json`），`wf sync` 会拒绝覆盖以防误删你的文件；备份移走后再重新同步即可。
- **从更早版本的配置迁移**：如果你之前用过早期测试版，在顶层写过 `workspace`、`roles`、`stacks` 或 `roster`，工具会提示迁移错误——把这些自定义配置挪到 `config:` 下面，再用 `generators` 替代旧的 `workspace` 即可。
