# starter — AI_Workflow 官方示范 Pack

本 Pack 是面向零假设微内核引擎的**标准示范模板**，展示如何在引擎完全不介入业务语义的前提下，由工作流 Pack 自身干净定义一套多 Agent 协作体系：

1. **全量配置示范**：[pack.yaml](pack.yaml) 完整列出引擎支持的全部配置项与缺省值。
2. **自定义岗位与排班**：通过 `config.roster`（由引擎四层合并至 `.ai-workflow/config.yaml`）+ `entry.md` + `content/roles/` 实现零侵入岗位认领。
3. **自定义事件总线**：通过 `generators.task`（`wf new task <id>` / `wf task <id>`）在 `docs/wip/<id>/` 实例化 `00-state.yaml`、`01-plan.md`、`02-verify.md`。
4. **多生成器示范**：额外示范 `generators.adr`（`wf new adr 001 --title "选型记录"`）。
5. **1:1 项目脚手架与忽略规则**：通过 `scaffold_dir: "scaffold"` 和 `gitignore` 自行定义项目文档骨架与忽略策略。
