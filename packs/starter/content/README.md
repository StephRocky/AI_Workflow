# starter 工作流（项目本地受管投影）

> 本目录由 `wf sync` 按四层继承（母版 → 组织派生 → `.ai-overrides/` → `.ai-overrides.local/`）编译生成，请勿直接手改。

## 目录索引
- `config.yaml`：四层合并后的生效配置（本工作流约定使用 `roster` 声明岗位排班）
- `constitution.md`：核心原则与纠正 AI 倒金字塔
- `workflow.md`：事件总线（`docs/wip/<id>/`）与协作主流程
- `roles/`：岗位职责说明书（`builder.md` / `reviewer.md`）
- `templates/`：命名生成器模板（`wf new task <id>` / `wf new adr <id>`）
