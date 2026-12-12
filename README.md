# AI_Workflow — 零假设、面向继承的多 Agent 工作流微内核

**AI_Workflow**（`@stephenrocky/ai-workflow` / CLI `wf`）是一个零全局侵入、源无关、基于**「四层不可变原型继承」**的极简工作流微内核引擎。

> **一句话定位**：**引擎只管理工作流，工作流自己管自己。**
> 引擎绝不定义任何业务或流程概念（岗位、排班、事件总线、文档目录、审查流转等全部由 Pack 自主定义）；引擎只提供多源继承、1:1 投影、四层配置与文件叠加、受管入口/忽略块注入、1:1 脚手架、命名模板生成器与完整性锁验。

---

## 仓库结构

```text
AI_Workflow/
├── src/               # @stephenrocky/ai-workflow 单包源码（微内核运行时 + wf CLI，同包导出 JS/TS SDK 与 bin）
├── packs/
│   └── starter/       # 官方标准示范 Pack（完整列举全部配置项与缺省值，示范岗位/排班/事件总线/多生成器）
├── docs/
│   ├── configuration-reference.md               # 全部配置项、缺省值与 CLI 权威参考手册
│   ├── manager-guide.md                         # 团队管理与私有 Pack 接入指南
│   └── v2-commercial-architecture-blueprint.md  # 第一性原理架构蓝图
└── tests/
    └── engine.test.ts # 四层继承、自由 config 合并、多生成器、安全归档、并发防损与纯基建巡检测试集
```

---

## 四层继承与业务项目结构

```text
业务项目/
├── .ai-project.yaml        # 入 Git：声明 pack 来源与项目级 config（可选）
├── .ai-project.local.yaml  # 进 .gitignore：个人本机 pack 覆写或个人 config（深度合并）
├── .ai-overrides/          # 可选，入 Git：项目级文件叠加层（同名覆写或 *.append.md 追加）
├── .ai-overrides.local/    # 可选，进 .gitignore：个人局部文件叠加层
├── .ai-workflow/           # 进 .gitignore：四层实时编译后的只读投影目录
│   ├── .lock.json          # 引擎版本与完整性锁
│   ├── config.yaml         # 引擎自动生成的四层深度合并配置（非空时生成）
│   └── ...                 # Pack content_dir 1:1 投影内容（完全由 Pack 自行设计）
├── AGENTS.md               # 项目自有工程文档（顶部仅注入 Pack 自声明的受管入口块）
└── .gitignore              # 自动维护引擎 5 项控制面忽略 + Pack 自声明忽略规则
```

---

## 快速上手

- **运行要求**：Node.js `>= 20.0.0`（Pure ESM，零原生 C++ 依赖，唯一运行时依赖 `yaml`）。

```bash
# 全局安装 CLI
npm install -g @stephenrocky/ai-workflow@alpha

# 接入本地或远端私有 Git Pack Monorepo
wf init . \
  --pack git+https://github.com/<owner>/<pack-repo>.git \
  --ref software-dev/v2.1.0-alpha.1 \
  --subdir packs/software-dev

# 同步投影 & 基础设施体检
wf sync
wf doctor

# 卸载工作流，默认保留叠加目录、个人叠加目录的 Git 忽略规则和业务文档
wf uninstall
wf uninstall --dry-run
# 同时清理叠加目录及其受管 Git 忽略规则
wf uninstall --purge

# 调用 Pack 自声明的命名生成器（wf task 等价于 wf new task）
wf new task feat-demo --title "示例需求" --var LEVEL=M
wf task feat-demo --title "示例需求"
```

### 新建 Pack

```bash
wf pack init ./my-pack --name my-pack
wf pack validate ./my-pack
```

新建命令仅写入 `pack.yaml` 的四个必填字段。按需在清单里声明入口、脚手架和生成器，或在默认的 `content/` 中放入要投影的文件。

完整配置项与缺省值请参阅 [docs/configuration-reference.md](docs/configuration-reference.md)，官方示范 Pack 请直接参阅 [packs/starter/pack.yaml](packs/starter/pack.yaml)。

---

## 本地开发与质量门禁

仓库开发使用 Node.js `>=22.13` 和 `pnpm@11.18.0`。已发布 CLI 的运行要求为 Node.js `>=20`。

```bash
pnpm install
pnpm run check   # Biome Lint + tsup 构建 + TS 严格类型检查 + Vitest 单元测试 + publint 发包校验
```
