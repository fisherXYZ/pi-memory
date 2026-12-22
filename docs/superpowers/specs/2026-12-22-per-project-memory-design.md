# pi-memory 分项目记忆存储（per-project memory）设计

日期：2026-12-22
状态：已确认（行为设计沿用 @askjo/pi-mem 移植版，用户 2026-12-22 逐项确认；qmd 方案选 A）

## 意图与背景

pi-memory（jayzeng/pi-memory，单文件 index.ts + qmd 语义搜索）把所有记忆存在全局
`~/.pi/agent/memory/`，所有项目共享，跨项目污染。目标与 @askjo/pi-mem 移植版相同：
启动时按项目询问「全局记忆 / 独立记忆」，独立模式完全隔离。

**原始设计**（行为权威）：`c:/Users/feiyu/Project/PiExtension/pi-mem/docs/superpowers/specs/2026-12-22-per-project-memory-design.md`
（该仓库的 @askjo/pi-mem 分支已完整实现并通过评审，本设计是其向 pi-memory 的移植。）

## 与原始设计的差异（pi-memory 结构特有）

1. **单文件约定**：所有新代码进 `index.ts`（AGENTS.md：keep index.ts self-contained），
   测试放新文件 `test/scope.test.ts`（`npm test` 脚本相应更新）。
2. **scope 切换用现成钩子 `_setBaseDir(dir)`**：模块级 `MEMORY_DIR/MEMORY_FILE/SCRATCHPAD_FILE/DAILY_DIR/RECOVERY_DIR`
   一次性全部切换；全局模式用 `_resetBaseDir()`（尊重 `PI_MEMORY_DIR`）。
3. **qmd 集成（新决策点，方案 A，用户已确认）**：
   - collection 名不再硬编码 `"pi-memory"`，改为模块级活动名：全局模式 `"pi-memory"`（用户现有 collection 不动），
     独立模式 `pi-memory-<dirName 清洗后>`（dirName = `<basename>-<hash8>`，非法字符替换为 `-`）。
   - 所有 qmd 调用点（setupQmdCollection 的 add/context/cache-seed、checkCollection 两处调用、
     runQmdSearch 的 `-c` 参数、安装/配置提示文案）统一读活动名。
   - 复用现有「session_start 自动建 collection + ensureQmdEmbed 自动补嵌」机制；
     新项目首次语义搜索慢一次（需 embed），属预期。
   - `qmd update` 不带 collection 名，无需改动。
4. **同步源**：`globalMemoryFile() = path.join(resolveMemoryDir(), "MEMORY.md")`——
   `resolveMemoryDir()` 天然与 scope 无关（尊重 PI_MEMORY_DIR）；源 === 当前 MEMORY_FILE 时跳过同步
   （PI_MEMORY_DIR 退化组合，与移植版 M1 修复一致）。
5. **注册表位置**：恒为默认 `<home>/.pi/agent/memory/projects/registry.json`（基础设施，
   不随 PI_MEMORY_DIR 移动）。新增 `resolveAgentDir(env)` helper（home 解析与 resolveMemoryDir 一致，
   含 `"~"` 回退），resolveMemoryDir 重构为复用同一 home 解析（输出必须逐字节不变）。
6. **事件挂接**：仅 `session_start`（pi-memory 无 session_switch 处理器；/resume 会重发 session_start）。
   scope 解析必须在 `detectQmd()` 之前完成，collection 活动名才能正确。
7. **测试栈**：bun:test（expect 风格），基线 `npm test` = 197 过 / 0 败（本机已验证），
   所有改动后必须保持全绿。

## 目标 / 非目标

**目标**（与原始设计相同）：
- 新项目首次启动交互询问：全局记忆 or 独立记忆（每个新项目都问）
- 独立模式：memoryDir 移到 `<默认 agentDir>/memory/projects/<名>-<hash8>/`，与全局完全隔离
  （创建时逐条同步除外：不读、不搜、不写全局 MEMORY.md；qmd 只查项目 collection）
- 创建独立记忆时逐条询问是否把全局 MEMORY.md 已有条目同步（复制）进项目
- 选择持久化到注册表，支持手改切换
- 默认行为零变化（全局模式 = 现状，含 qmd collection 名 "pi-memory"）

**非目标 / 反目标**：
- 不自动迁移、不删除任何已有数据
- 独立模式不做跨项目搜索、不读全局
- 不改 qmd 全局 collection 的任何配置
- 不动 exit summary / lifecycle / before_agent_start 注入逻辑（模块状态切换后自动正确）

## 约束（来自 AGENTS.md 与本设计）

- 单文件 index.ts；tabs 缩进、分号、双引号；Conventional Commits
- TDD 强制（red → green → refactor）；基线 197/0 必须保持
- `PI_MEMORY_DIR` 在 project 模式下仍优先（退化组合：路径与 collection 名都回全局行为，跳过同步）
- `PI_MEMORY_SCOPE=global|project` 强制覆盖：跳过询问、不写注册表；非法值视同未设置
- headless（`ctx.hasUI === false`）且无 env、无注册表记录：本次会话用 global，不写注册表
- 注册表 JSON 损坏/缺失 → 视同空表，不抛异常；writeRegistry 原子写（temp + rename）
- 独立模式隔离保证：项目会话不读/不搜/不写全局 MEMORY.md（唯一例外：创建时的一次性同步读取）

## 方案（Approaches）

行为设计沿用已确认的原始设计（启动询问 + 注册表 + 逐条同步）。实现路径对比：
1. **移植 @askjo/pi-mem 分支的 lib.ts 纯函数 + 适配 _setBaseDir**（选定）：逻辑已评审通过，
   测试可基本照搬；pi-memory 的 _setBaseDir 钩子比 config 重建更干净。
2. 在 pi-memory 里重新设计：重复劳动，放弃。
3. 双包并存（@askjo 版与 pi-memory 版）：用户已否决，只做 pi-memory。

## 留给 builder 的细节

- 提示文案与询问时机（session_start 内、detectQmd 之前）
- dirName → qmd collection 名的清洗规则细节（`[^A-Za-z0-9._-]` → `-`）
- 测试的 exec 注入方式（复用 unit.test.ts 的 _setExecFileForTest 模式）