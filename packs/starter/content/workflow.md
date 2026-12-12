# starter 协作主流程与事件总线

## 事件总线协议（`docs/wip/<id>/`）
通过 `wf task <id> --title "<标题>"`（等价于 `wf new task <id>`）生成工作单元：
- `00-state.yaml`：状态指针（`phase` / `current_role`），每次交接必须更新。
- `01-plan.md`：目标、验收标准与分工边界。
- `02-verify.md`：实跑构建/测试证据与人类验收要点。

## 流转步骤
1. **`builder`（实现岗）**：澄清需求边界 → 写 `01-plan.md` → 完成实现与初步自检 → 更新 `00-state.yaml` 交 `reviewer`。
2. **`reviewer`（审查岗）**：独立新会话审查全部改动 → 实际运行项目构建、Lint 与测试 → 将实证结果写入 `02-verify.md`。
3. **人类验收**：确认通过后由 `builder` 清理 `docs/wip/<id>/` 并按规范提交；打回则优先补单测/硬约束后复测。
