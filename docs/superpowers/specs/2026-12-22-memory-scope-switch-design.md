# pi-memory 记忆作用域切换（memory_scope 工具 + /memory 指令）设计

日期：2026-12-22
状态：已确认（用户 2026-12-22 会话中批准方案与设计；本文字化存档）

## 意图与背景

用户主要在 pi-webview（RPC 模式）里启动和恢复项目。修复 bc0eda9（scope 询问仅 TUI 模式）后，
webview 里没有任何入口可以选择/切换项目记忆作用域（global ↔ project）：RPC 协议没有指令执行
通道，pi-webview 把无法执行的斜杠指令文本当普通消息转发给模型（0.10.3 源码核实）。
目标：提供一个在 webview 与终端两边都能用、且当前会话立即生效的切换机制。

## 目标 / 非目标

目标：

- 切换项目记忆作用域（global ↔ project），持久化到 registry.json。
- 全场景可用：webview 聊天（agent 调工具）、TUI（指令 + 工具）、headless（工具）。
- 当前会话立即生效（记忆路径 + qmd collection + 快照刷新）。
- 状态查询：当前模式、生效路径、collection 名、registry/env 情况。

非目标：

- 不写任何 pi-webview 专属代码（工具是 pi 核心机制，webview 只转发聊天，无需感知）。
- **不迁移记忆内容**：切换只换生效位置（记忆路径 + qmd collection）；旧目录内容原样保留
  （用户 2026-12-22 确认）。全局→项目首次切换时仅提示未复制条数，迁移由用户显式发起。
- 工具/指令路径不做逐条同步确认（非 TUI 上下文交互对话框不可靠）；启动时的交互同步流程
  （仅 TUI）保持原样。
- 不做「应用于以后所有项目」的默认作用域（registry 保持 per-project）。

## 约束

- RPC 模式无法执行斜杠指令；pi-webview 将扩展指令文本发给模型（源码核实）。
- 作用域状态 = 模块级路径（MEMORY_FILE 等，经 `_setBaseDir` 切换）+ `activeQmdCollection`；
  `resolveAndApplyScope` 只在 session_start 运行，中途切换必须保持两者一致。
- AGENTS.md：TDD（RED→GREEN）；index.ts 自包含；制表符/分号/双引号。
- `/memory` 不与 pi 内建指令冲突（内建：reload、login、logout、import、share、scoped-models、
  changelog、hotkeys、quit、model、thinking、compact、new、name、settings）。

## 方案（Approaches）

考虑过三种：

1. **仅斜杠指令**（`/memory global|project|status`）：否决——实际只在 TUI 可用；webview 无法
   执行指令（文本被发给模型），用户的主场景失败。
2. **仅工具**（`memory_scope`）：全场景可用，但 TUI 缺直接路径，且每次切换消耗一次模型回合。
3. **工具 + 指令共用一个核心函数**（选定，用户批准）：工具覆盖 webview/TUI/headless；指令给
   TUI 提供零模型回合路径；webview 里指令文本自然退化为「发给模型 → 模型调工具」。

## 设计

### 核心函数 `switchMemoryScope(mode)`（工具与指令共用）

1. `PI_MEMORY_SCOPE` env 守卫：已设置时拒绝切换并说明 env 优先（session_start 时 env 覆盖
   registry，切了也会被覆盖）。
2. 用现有 `resolveProjectRoot` / `normalizeProjectKey` 从 ctx.cwd 解析项目根 + key。
3. `setProjectMode` + `writeRegistry`（原子写）持久化选择。
4. `applyMemoryScope(mode, root, dirName)`——切换模块路径与 qmd collection 活动名。
5. 首次切到 project 且全局 MEMORY.md 有条目：不做逐条交互同步，改为在返回结果中提示
   「有 N 条全局记忆未复制」。注意：切换已写 registry，之后再在终端启动不会再触发同步
   流程（有记录直接复用）；迁移途径 = 聊天里让 agent 逐条复制（读全局文件 + memory_write
   写入当前作用域）/ 手动复制 / 删除 registry 记录后在终端重跑。反方向（project→global）
   同样不迁移：项目目录内容原样保留，只是不再活跃。
6. `refreshMemorySnapshot("scope-switch")`——当前会话上下文按新作用域重建（稀有、故意的操作，
   与现有「删除/恢复时刷新快照」策略一致）。
7. qmd collection：复用 session_start 的序列（checkCollection → setupQmdCollection →
   ensureQmdEmbed）为的作用域建/验 collection；qmd 不可用时静默跳过。

### 工具 `memory_scope`

- 参数：`action: "global" | "project" | "status"`（必填）。
- global/project：执行 switchMemoryScope，返回人类可读结果（新模式、生效路径、是否有未同步条目）。
- status：报告当前生效模式 + 记忆路径 + qmd collection 名（取自模块状态），以及本项目 registry
  记录（若有）与 PI_MEMORY_SCOPE（若设）。
- 工具描述写明 agent 何时该调用（用户想改变当前项目的记忆作用域时）。

### 指令 `/memory`

- `/memory global|project|status`——TUI handler 调同一核心函数，零模型回合。
- `getArgumentCompletions` 提供 global/project/status 补全。
- webview 里指令文本退化为普通消息，模型可经工具完成切换（README 说明）。

### 错误与边界

- PI_MEMORY_DIR 退化组合（project + PI_MEMORY_DIR）：applyMemoryScope 已回退 env 目录；
  status/切换提示如实报告生效位置。
- registry 写失败：把错误信息返回给用户。
- 无 git / 异常 cwd：沿用 resolveProjectRoot 回退（cwd），与 session_start 行为一致。

## 留给 builder 的细节

- qmd collection 建立序列在工具内同步执行还是延迟（建议：同步，与 session_start 一致，
  用户得到确定结果）。
- status 的「来源」呈现（建议：不追踪 source，直接报告模块状态 / registry / env 三个事实）。
- 测试组织：建议新增 test/memory-scope-switch.test.ts（或并入 scope.test.ts）；对
  switchMemoryScope 核心做单测（env 守卫、registry 写入、路径切换、未同步提示、status），
  temp HOME + fake ctx。
- 工具/指令注册写法与现有 7 个工具（pi.registerTool）及 examples/extensions/commands.ts 的
  pi.registerCommand 模式保持一致。

## 规模

小到中等：1 个工具 + 1 个指令 + 1 个共用核心函数 + 测试 + README/CHANGELOG。全程 TDD。