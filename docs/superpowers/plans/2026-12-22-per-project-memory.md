# pi-memory 分项目记忆实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** pi-memory 启动时按项目询问「全局记忆 / 独立记忆」，独立模式把全部记忆文件（含 qmd collection）隔离到 `<默认 agentDir>/memory/projects/<名>-<hash8>/`。

**Architecture:** 全部代码进单文件 `index.ts`（仓库约定）。纯函数（项目识别、注册表、决策、条目解析、collection 名派生）直接导出供 bun:test 测试；scope 切换复用现有 `_setBaseDir`/`_resetBaseDir` 钩子；`session_start` 在 `detectQmd()` 之前完成 scope 解析。测试放 `test/scope.test.ts`。

**Tech Stack:** TypeScript 单文件扩展、bun:test（expect 风格）、biome lint、tsc --noEmit typecheck。测试：`bun test test/scope.test.ts`；全量：`npm test`。

**Spec:** `docs/superpowers/specs/2026-12-22-per-project-memory-design.md`（行为权威：`c:/Users/feiyu/Project/PiExtension/pi-mem/docs/superpowers/specs/2026-12-22-per-project-memory-design.md`）

## Global Constraints

- 默认（全局）行为零变化：`resolveMemoryDir()` 重构后输出逐字节不变；全局模式 qmd collection 名仍是 `"pi-memory"`；既有 197 个单测全绿
- 独立模式与全局完全隔离：不读、不搜、不写全局 MEMORY.md（创建时一次性同步除外）；qmd 只查项目 collection
- `PI_MEMORY_DIR` 在 project 模式下仍优先（退化组合：路径与 collection 名回全局行为、跳过同步）
- `PI_MEMORY_SCOPE=global|project` 强制覆盖：跳过询问、不写注册表；非法值视同未设置
- headless 且无 env、无注册表记录：本次会话用 global，不写注册表
- 注册表恒在默认 `<home>/.pi/agent/memory/projects/registry.json`（不随 PI_MEMORY_DIR 移动）；损坏/缺失视同空表；写入必须原子（temp + rename）
- 不迁移、不删除任何已有数据；不动 exit summary / lifecycle / before_agent_start 逻辑
- 代码风格：tabs、分号、双引号；Conventional Commits（feat:/fix:/test:/docs:）
- 每个任务结束跑全量 `npm test`（基线 197/0，之后递增），全绿才提交
- 工作会话按 AGENTS.md 要求写 pi-memory 每日日志（memory_write target=daily）

## Review Focus

1. **全局模式零变化**：resolveMemoryDir 重构 + qmd collection 名线程化后，全局会话的 qmd 参数、路径、提示文案与改动前一致 → Task 2/4 测试 + 既有 197 测全绿
2. **PI_MEMORY_DIR 优先级与注册表位置稳定**：设了 PI_MEMORY_DIR 时 project 模式不劫持路径；注册表不随 PI_MEMORY_DIR 移动 → Task 2/5 测试
3. **qmd 隔离**：独立模式的 collection 名派生自 dirName，且任何代码路径不再硬编码查询 `"pi-memory"`（独立模式下）→ Task 4 测试
4. **headless / 无 UI**：不询问、回退 global、不写注册表 → Task 2 decideScope 测试
5. **注册表损坏 / 全局 MEMORY.md 为空**：同步流程优雅跳过 → Task 2/3 测试 + Task 5 手动冒烟
6. **Windows 路径**：键规范化、git 根查找（.git 为文件）、盘符大小写 → Task 1 测试（原样移植已评审实现）

---

### Task 1: 项目识别与目录命名（index.ts 纯函数）

**Files:**
- Modify: `index.ts`（Paths 区块之后新增 `// --- Project identity ---` 区块）
- Create: `test/scope.test.ts`
- Test: `test/scope.test.ts`

**Interfaces:**
- Produces（原样移植 @askjo/pi-mem 分支已评审实现，含 M4 修复）:
  - `export function resolveProjectRoot(cwd: string): string` —— 向上找含 `.git`（目录或文件）的祖先；无则返回 cwd
  - `export function normalizeProjectKey(rootPath: string): string` —— resolve + 尽力 realpath；正斜杠；win32 盘符小写；realpath 失败且 win32 时整体小写（M4）
  - `export function projectDirName(rootPath: string): string` —— `<basename>-<sha256(key)前8位>`
  - 需要 `import { createHash } from "node:crypto"`（现有 import 是 randomUUID，扩展之）

- [ ] **Step 1: 写失败测试** —— `test/scope.test.ts`（bun:test 风格）：

```typescript
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { normalizeProjectKey, projectDirName, resolveProjectRoot } from "../index.ts";

function makeTempDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "pi-memory-scope-"));
}

describe("resolveProjectRoot", () => {
	test("finds the git root from a subdirectory", () => {
		const root = makeTempDir();
		fs.mkdirSync(path.join(root, ".git"), { recursive: true });
		const sub = path.join(root, "src", "deep");
		fs.mkdirSync(sub, { recursive: true });
		expect(resolveProjectRoot(sub)).toBe(root);
	});
	test("accepts .git as a file (worktrees)", () => {
		const root = makeTempDir();
		fs.writeFileSync(path.join(root, ".git"), "gitdir: /elsewhere\n");
		expect(resolveProjectRoot(root)).toBe(root);
	});
	test("falls back to cwd when there is no git anywhere", () => {
		const dir = makeTempDir();
		expect(resolveProjectRoot(dir)).toBe(path.resolve(dir));
	});
});

describe("normalizeProjectKey", () => {
	test("is stable across path spelling differences of the same real dir", () => {
		const dir = makeTempDir();
		expect(normalizeProjectKey(dir)).toBe(normalizeProjectKey(dir + path.sep));
	});
	test("uses forward slashes and a lowercase drive letter for a real dir", () => {
		const dir = makeTempDir();
		const key = normalizeProjectKey(dir);
		expect(key.includes("\\")).toBe(false);
		if (process.platform === "win32") expect(key).toMatch(/^[a-z]:/);
	});
	test("is case-stable for nonexistent windows paths (realpath-failure fallback)", () => {
		if (process.platform !== "win32") return;
		expect(normalizeProjectKey("C:\\Proj\\A")).toBe(normalizeProjectKey("c:\\proj\\a"));
	});
});

describe("projectDirName", () => {
	test("is basename plus 8 hex chars of sha256", () => {
		expect(projectDirName("c:/Users/feiyu/Project/PiExtension/pi-memory")).toMatch(/^pi-memory-[0-9a-f]{8}$/);
	});
	test("is deterministic and distinguishes same-basename dirs", () => {
		expect(projectDirName("c:/a/proj")).toBe(projectDirName("c:/a/proj"));
		expect(projectDirName("c:/a/proj")).not.toBe(projectDirName("c:/b/proj"));
	});
});
```

- [ ] **Step 2: 运行确认失败**

Run: `bun test test/scope.test.ts`
Expected: FAIL（导出不存在）

- [ ] **Step 3: 在 index.ts 实现** —— 三个函数原样移植（@askjo/pi-mem 分支 lib.ts 的 `--- Project identity ---` 区块，含 M4 的 `hasRealpath` 逻辑）。

- [ ] **Step 4: 运行确认通过 + 全量**

Run: `bun test test/scope.test.ts` → 8 过；`npm test` → 197 + 8 全绿

- [ ] **Step 5: 提交**

```bash
git add index.ts test/scope.test.ts
git commit -m "feat: add project identity helpers for per-project memory"
```

---

### Task 2: 注册表、scope 解析与决策（index.ts 纯函数）

**Files:**
- Modify: `index.ts`（`// --- Memory scope ---` 区块）
- Test: `test/scope.test.ts`（追加）

**Interfaces:**
- Consumes: `resolveAgentDir`（本任务新增）
- Produces:
  - `export function resolveAgentDir(env: MemoryEnv = process.env): string` —— `<home>/.pi/agent`；home 解析与 resolveMemoryDir 完全一致（含 `"~"` 回退）。**重构** resolveMemoryDir 复用同一 home 解析（输出逐字节不变）
  - `export type MemoryScope = "global" | "project"`
  - `export interface RegistryEntry { mode: MemoryScope; dir: string; chosenAt: string }`
  - `export interface Registry { projects: Record<string, RegistryEntry> }`
  - `export function registryPath(agentDir: string): string` —— 正斜杠拼接 `<agentDir>/memory/projects/registry.json`
  - `export function readRegistry(file: string): Registry` —— 缺失/损坏/类型错误一律 `{ projects: {} }`
  - `export function writeRegistry(file: string, registry: Registry): void` —— 原子写（temp + rename，失败清理 tmp 并 rethrow）
  - `export function setProjectMode(registry: Registry, key: string, mode: MemoryScope, dir: string): Registry` —— 返回新对象
  - `export function parseScopeEnv(env: MemoryEnv): MemoryScope | undefined` —— 仅接受 PI_MEMORY_SCOPE 的 global/project
  - `export type ScopeDecisionSource = "env" | "registry" | "prompt" | "headless"`
  - `export function decideScope(input: { envScope?: MemoryScope; entry?: RegistryEntry; hasUI: boolean }): { mode?: MemoryScope; source: ScopeDecisionSource; persist: boolean }` —— 优先级 env > entry > headless(global, 不持久化) > prompt

- [ ] **Step 1: 写失败测试**（registry 往返/损坏/无效条目/原子写无残留、resolveAgentDir home 解析与 PI_CODING 无关、parseScopeEnv、decideScope 四分支——照搬 @askjo 分支测试语义，bun expect 风格）

- [ ] **Step 2: 运行确认失败** —— `bun test test/scope.test.ts`

- [ ] **Step 3: 实现** —— 原样移植 @askjo 分支 `--- Memory scope registry ---` 区块（含 M2 原子写、M1 相关 registryPath 正斜杠）；新增 resolveAgentDir + resolveMemoryDir 重构（home 解析提取为内部函数 resolveHome，两处复用）。

- [ ] **Step 4: 运行确认通过 + 全量** —— scope 测试全绿；`npm test` 全绿（**resolveMemoryDir 既有测试必须原样通过**——输出逐字节不变的证明）

- [ ] **Step 5: 提交** —— `feat: add memory-scope registry and decision logic`

---

### Task 3: MEMORY.md 条目解析与同步写入（index.ts 纯函数）

**Files:**
- Modify: `index.ts`（`// --- Memory entry sync ---` 区块）
- Test: `test/scope.test.ts`（追加）

**Interfaces:**
- Produces（原样移植，含 M1 修复语义）:
  - `export interface MemoryEntry { marker: string; text: string }`
  - `export function parseMemoryEntries(content: string): MemoryEntry[]` —— 按顶格 `^<!--.*-->$` 切块；首标记前文本为无标记条目；空条目跳过
  - `export function formatSyncedEntries(entries: MemoryEntry[]): string`
  - `export function appendEntriesToFile(file: string, entries: MemoryEntry[]): number` —— mkdir -p；已存在非空内容时按其结尾换行决定 `\n`/`\n\n` 前缀（M1 修复后的逻辑）；创建文件；返回条数

- [ ] **Step 1: 写失败测试** —— 照搬 @askjo 分支 tests/scope.test.ts 的 parseMemoryEntries / formatSyncedEntries / appendEntriesToFile 三组测试（含"append copies entries without touching a separate source file"），bun expect 风格
- [ ] **Step 2: 运行确认失败**
- [ ] **Step 3: 实现** —— 原样移植
- [ ] **Step 4: 运行确认通过 + 全量**
- [ ] **Step 5: 提交** —— `feat: add MEMORY.md entry parsing and sync-append helpers`

---

### Task 4: qmd collection 名派生与线程化

**Files:**
- Modify: `index.ts`（qmd 相关函数）
- Test: `test/scope.test.ts`（追加）

**Interfaces:**
- Consumes: Task 1 的 `projectDirName`（dirName 形态）
- Produces:
  - `export function deriveQmdCollectionName(mode: MemoryScope, dirName?: string): string` —— global → `"pi-memory"`；project → `"pi-memory-" + dirName.replace(/[^A-Za-z0-9._-]/g, "-")`（dirName 缺省时用 `"project"` 占位？——不：project 模式必须带 dirName，缺省抛错或返回全局名；**决定：dirName 缺省返回 `"pi-memory"` 并依赖调用方保证**，测试钉住两种输入）
  - 模块级 `let activeQmdCollection = "pi-memory"` + `export function qmdCollection(): string`
  - 线程化替换硬编码 `"pi-memory"`（功能点）：`setupQmdCollection`（add 的 --name、context 的 -c、cache seed）、`searchRelevantMemories` 的 `checkCollection`、`session_start` 的 `checkCollection`、`runQmdSearch` 的 `-c` 参数；提示文案（qmdInstallInstructions/qmdCollectionInstructions）用 `qmdCollection()` 动态化
  - `qmd update`（scheduleQmdUpdate/runQmdUpdateNow）不带名字，不改

- [ ] **Step 1: 写失败测试** —— deriveQmdCollectionName：global → "pi-memory"；project + "proj-a1b2c3d4" → "pi-memory-proj-a1b2c3d4"；project + 含中文/空格 dirName → 非法字符变 `-` 且保留 hash 后缀。线程化：用 unit.test.ts 的 `_setExecFileForTest` 模式——`_setBaseDir` 到临时目录后手动把 activeQmdCollection 切到项目名（通过 applyMemoryScope，Task 5 才导出——**本任务先测 deriveQmdCollectionName 纯函数 + setupQmdCollection 在全局模式下的 exec 参数仍为 "pi-memory"**）
- [ ] **Step 2: 运行确认失败**
- [ ] **Step 3: 实现**
- [ ] **Step 4: 运行确认通过 + 全量**（既有 qmd 相关测试——setupQmdCollection/runQmdSearch 参数断言——必须原样通过：全局模式默认名不变）
- [ ] **Step 5: 提交** —— `feat: derive qmd collection name from memory scope`

---

### Task 5: scope 应用与会话接线（index.ts 集成）

**Files:**
- Modify: `index.ts`（session_start 处理器 + 新函数）
- Test: `test/scope.test.ts`（追加）+ `package.json`（test 脚本加入 scope.test.ts）

**Interfaces:**
- Consumes: Task 1-4 全部
- Produces:
  - `export function applyMemoryScope(mode: MemoryScope, projectRoot?: string, dirName?: string): void` —— project 且无 PI_MEMORY_DIR：`_setBaseDir(path.join(resolveAgentDir(), "memory", "projects", dirName ?? projectDirName(root)))` + activeQmdCollection = 派生名；project 但有 PI_MEMORY_DIR（退化）：`_resetBaseDir()` + 全局 collection 名；global：`_resetBaseDir()` + 全局 collection 名
  - `export function globalMemoryFile(): string` —— `path.join(resolveMemoryDir(), "MEMORY.md")`（resolveMemoryDir 与 scope 无关）
  - `async function resolveAndApplyScope(ctx)`（不导出，session_start 内）—— env → root/key/registry → decideScope → prompt（两选项，ctx.ui.select，取消则维持全局不写注册表）→ applyMemoryScope + writeRegistry（persist 时）→ 同步流程（source === "prompt" && mode === "project" && globalMemoryFile() !== MEMORY_FILE）
  - session_start：`await resolveAndApplyScope(ctx).catch(() => {});` 放在 exit summary/terminal 设置之后、`detectQmd()` 之前

- [ ] **Step 1: 写失败测试** —— applyMemoryScope：project → MEMORY_DIR 在 projects/<dirName> 下（经 _resetBaseDir 后断言文件路径）；project + PI_MEMORY_DIR → 路径 = PI_MEMORY_DIR（退化）；global → 默认路径；再跑一次 global 恢复。同步流程的纯部分已由 Task 3 覆盖，UI 胶水靠手动冒烟
- [ ] **Step 2: 运行确认失败**
- [ ] **Step 3: 实现** + package.json test 脚本改为 `bun test test/unit.test.ts test/scope.test.ts`
- [ ] **Step 4: 运行确认通过 + 全量**
- [ ] **Step 5: 手动冒烟**（隔离环境，不动用户真实数据）：
  1. 临时目录 git init + `PI_CODING_AGENT_DIR` 不适用（pi-memory 不支持）——改用临时 HOME：`HOME=<tmp> pi -e ./index.ts -p "reply OK"`（headless → global 回退，验证不崩）
  2. `HOME=<tmp> PI_MEMORY_SCOPE=project pi -e ./index.ts -p "reply OK"` → `<tmp>/.pi/agent/memory/projects/<名>-<hash8>/` 生成、无注册表
  3. TUI 交互（用户或人工）：两选项询问 → 选独立 → 注册表 + 项目目录 + 逐条同步
- [ ] **Step 6: 提交** —— `feat: wire per-project memory scope into session start`

---

### Task 6: 文档

**Files:**
- Modify: `README.md`、`index.ts` 头注释

**Interfaces:**
- Consumes: Task 5 定下的行为

- [ ] **Step 1: README** —— 新增 "Per-project memory" 小节（询问流程、注册表位置与手改、项目目录命名、逐条同步、qmd 每项目 collection、PI_MEMORY_SCOPE、headless 回退）；环境变量说明补 PI_MEMORY_SCOPE
- [ ] **Step 2: index.ts 头注释** —— Layout 补 project 模式路径与注册表
- [ ] **Step 3: 全量测试** —— `npm test` 全绿
- [ ] **Step 4: 提交** —— `docs: document per-project memory scope`
- [ ] **Step 5: 按 AGENTS.md 写每日日志**（memory_write target=daily，记录本次工作）