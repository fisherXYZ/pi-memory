# 记忆作用域切换（memory_scope 工具 + /memory 指令）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 pi-memory 的项目记忆作用域（global ↔ project）可以在 pi-webview（RPC）和终端（TUI）里随时切换并立即生效，内容零迁移。

**Architecture:** 一个共用核心函数 `switchMemoryScope`（env 守卫 → 写 registry → `applyMemoryScope` 切路径/collection → 未同步计数 → 快照刷新 → qmd collection .ensure）+ 只读的 `describeMemoryScope`；两个入口：`memory_scope` 工具（全场景，agent 调用）与 `/memory` 斜杠指令（TUI 零模型回合；webview 里退化为发给模型→模型调工具）。

**Tech Stack:** TypeScript 单文件扩展（`index.ts`，pi 直接加载，无构建步骤）；TypeBox（`@earendil-works/pi-ai` 的 `Type`/`StringEnum`）；bun:test 测试栈。

**Spec:** `docs/superpowers/specs/2026-12-22-memory-scope-switch-design.md`

## Global Constraints

- `index.ts` 保持自包含单文件（AGENTS.md：不加构建步骤）；新测试放 `test/memory-scope-switch.test.ts`。
- 格式：制表符缩进、分号、双引号；函数 `camelCase`、类型 `PascalCase`、工具名 `snake_case`。
- TDD：每个行为先写失败测试（RED）再实现（GREEN）；基线 `npm test` 当前 **239 过 / 0 败**，改动后必须保持全绿。
- 测试一律用临时目录 + env 保存/恢复（HOME、PI_MEMORY_DIR、PI_MEMORY_SCOPE），**不得触碰真实 `~/.pi/agent/memory`**；qmd 相关测试用 `_setExecFileForTest` / `_clearQmdStatusCaches` / `_resetExecFileForTest` 钩子。
- Conventional Commits（feat:/fix:/docs:）；分支 `per-project-memory`，**不合并 main**。
- 切换语义（用户已确认）：**只换生效位置，不迁移内容**；工具/指令路径不做逐条同步确认。

## Review Focus

使用者最可能踩到、但单个任务的测试未必覆盖的输入/失败模式（每条都已在 owning task 里配了测试）：

1. `PI_MEMORY_SCOPE` 已设置时切换 —— 必须拒绝并说明 env 优先（session_start 时 env 覆盖 registry）。→ Task 1 测试 1。
2. 首次切到 project 且全局 MEMORY.md 有条目 —— 内容**不得**被复制，须报告条数，全局文件逐字节不变。→ Task 1 测试 4。
3. project → global 切回 —— registry 更新、路径复位（尊重 PI_MEMORY_DIR）、项目目录内容原样保留。→ Task 1 测试 3。
4. 切换时 qmd 不可用或 qmd 调用失败 —— 切换本身必须成功，静默跳过，不崩溃。→ Task 2 测试 3/4。
5. `/memory` 无参数或未知参数 —— 给出用法提示，不改 registry、不崩溃。→ Task 4 测试 4。

## File Structure

- **Modify `index.ts`**：新增 `activeScopeMode` 模块变量（`applyMemoryScope` 内记录）；新增导出 `switchMemoryScope`、`describeMemoryScope`、类型 `ScopeSwitchOutcome`/`ScopeStatus`；新增 `ensureQmdForActiveScope()`；default export 内注册 `memory_scope` 工具与 `memory` 指令。
- **Create `test/memory-scope-switch.test.ts`**：核心函数 + qmd + 工具 + 指令的全部测试（沿用 `test/scope.test.ts` 的 temp-dir/env 模式）。
- **Modify `package.json`**：`test` 脚本追加新测试文件。
- **Modify `README.md` / `CHANGELOG.md`**：文档（Task 5）。

---

### Task 1: 核心函数 `switchMemoryScope` / `describeMemoryScope`

**Files:**
- Modify: `index.ts`
- Create: `test/memory-scope-switch.test.ts`
- Modify: `package.json`（`"test": "bun test test/unit.test.ts test/scope.test.ts test/memory-scope-switch.test.ts"`）

**Interfaces:**
- Consumes: 现有 `applyMemoryScope(mode, projectRoot?, dirName?)`、`resolveProjectRoot(cwd)`、`normalizeProjectKey(root)`、`projectDirName(root)`、`readRegistry(file)`、`writeRegistry(file, reg)`、`setProjectMode(reg, key, mode, dir)`、`registryPath(agentDir)`、`resolveAgentDir(env?)`、`resolveMemoryDir(env?)`、`globalMemoryFile()`、`parseMemoryEntries(content)`、`parseScopeEnv(env)`、`refreshMemorySnapshot(reason)`、模块变量 `MEMORY_DIR`/`activeQmdCollection`（经 `qmdCollection()` 读取）。
- Produces（Task 2/3/4 依赖）:
  ```ts
  export interface ScopeSwitchOutcome {
  	ok: boolean;
  	message: string;                 // 人类可读说明，恒有
  	mode?: MemoryScope;              // ok 时：切换后的模式
  	memoryDir?: string;              // ok 时：生效的记忆目录
  	qmdCollection?: string;          // ok 时：活动 collection 名
  	unsyncedGlobalEntries?: number;  // ok 且切到 project 时：未复制的全局条目数
  	blockedBy?: "env";               // !ok 时：拒绝原因
  }
  export interface ScopeStatus {
  	projectRoot: string;
  	projectKey: string;
  	mode: MemoryScope;               // 当前生效模式（activeScopeMode）
  	memoryDir: string;               // MEMORY_DIR
  	qmdCollection: string;           // 活动 collection 名
  	registryEntry?: RegistryEntry;   // 本项目记录（若有）
  	envScope?: MemoryScope;          // PI_MEMORY_SCOPE（若设）
  }
  export async function switchMemoryScope(
  	desired: MemoryScope,
  	cwd: string,
  	hooks?: {
  		refreshSnapshot?: (reason: string) => void; // 默认 (r) => refreshMemorySnapshot(r)
  		ensureQmd?: () => Promise<void>;            // Task 1 默认 no-op；Task 2 换为真实序列
  	},
  ): Promise<ScopeSwitchOutcome>
  export function describeMemoryScope(cwd: string): ScopeStatus
  ```

- [ ] **Step 1: 写失败测试**

创建 `test/memory-scope-switch.test.ts`。文件头注释仿 `test/scope.test.ts`；导入 bun:test 的 `describe/expect/test`、`node:fs/os/path`，以及 `../index.ts` 的：`_resetBaseDir`、`_resetExecFileForTest`、`_setExecFileForTest`、`_clearQmdStatusCaches`、`dailyPath`、`describeMemoryScope`、`globalMemoryFile`、`normalizeProjectKey`、`parseMemoryEntries`、`projectDirName`、`qmdCollection`、`readRegistry`、`registryPath`、`resolveAgentDir`、`resolveProjectRoot`、`switchMemoryScope`、`type RegistryEntry`。本地辅助（仿 scope.test.ts）：

```ts
function makeTempDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "pi-mem-switch-"));
}
function makeProjectDir(): string {
	const project = makeTempDir();
	fs.mkdirSync(path.join(project, ".git")); // 锚定项目根
	return project;
}
// env 保存/恢复：HOME、PI_MEMORY_DIR、PI_MEMORY_SCOPE（仿 scope.test.ts 的 restoreEnv 模式）
```

测试用例（断言即规格；每个测试 finally 里 `_resetBaseDir()` + 恢复 env）：

```ts
describe("switchMemoryScope", () => {
	// 1. env 守卫
	test("refuses to switch when PI_MEMORY_SCOPE is set", async () => {
		// setup: temp HOME; project; process.env.PI_MEMORY_SCOPE = "global"
		const outcome = await switchMemoryScope("project", project);
		expect(outcome.ok).toBe(false);
		expect(outcome.blockedBy).toBe("env");
		expect(outcome.message).toContain("PI_MEMORY_SCOPE");
		// registry 未被改动（projects 为空）
	});

	// 2. 切到 project：registry + 路径 + collection
	test("switching to project writes the registry and switches memory paths", async () => {
		// setup: temp HOME; project（无 registry 记录）
		const outcome = await switchMemoryScope("project", project);
		expect(outcome.ok).toBe(true);
		expect(outcome.mode).toBe("project");
		const root = resolveProjectRoot(project);
		const dirName = projectDirName(root);
		expect(outcome.memoryDir).toBe(path.join(home, ".pi", "agent", "memory", "projects", dirName));
		expect(outcome.qmdCollection).toBe(`pi-memory-${dirName}`);
		expect(dailyPath("2026-01-01")).toBe(path.join(outcome.memoryDir!, "daily", "2026-01-01.md"));
		const registry = readRegistry(registryPath(resolveAgentDir()));
		expect(registry.projects[normalizeProjectKey(root)]?.mode).toBe("project");
		expect(registry.projects[normalizeProjectKey(root)]?.dir).toBe(dirName);
	});

	// 3. 切回 global：registry 更新 + 路径复位 + 项目目录内容保留
	test("switching back to global resets paths and updates the registry", async () => {
		// setup: 先切 project（并往项目 daily 写一个文件作保留证据），再切 global
		const outcome = await switchMemoryScope("global", project);
		expect(outcome.ok).toBe(true);
		expect(outcome.mode).toBe("global");
		expect(outcome.memoryDir).toBe(path.join(home, ".pi", "agent", "memory"));
		expect(outcome.qmdCollection).toBe("pi-memory");
		expect(dailyPath("2026-01-01")).toBe(path.join(home, ".pi", "agent", "memory", "daily", "2026-01-01.md"));
		expect(readRegistry(registryPath(resolveAgentDir())).projects[key]?.mode).toBe("global");
		// 项目目录里先前写的文件仍在（不迁移、不删除）
	});

	// 4. 未同步计数 + 零迁移
	test("first switch to project reports unsynced global entries without copying them", async () => {
		// setup: 全局 MEMORY.md 写入 3 条（<!-- a -->\nentry one 等格式）
		const outcome = await switchMemoryScope("project", project);
		expect(outcome.ok).toBe(true);
		expect(outcome.unsyncedGlobalEntries).toBe(3);
		expect(outcome.message).toContain("3");
		// 全局文件逐字节不变；项目 MEMORY.md 未被创建
		expect(fs.readFileSync(globalFile, "utf-8")).toBe(originalContent);
		expect(fs.existsSync(path.join(projectMemoryDir, "MEMORY.md"))).toBe(false);
	});

	// 5. 无全局条目 → 0
	test("switch to project without global entries reports zero unsynced", async () => {
		const outcome = await switchMemoryScope("project", project);
		expect(outcome.unsyncedGlobalEntries).toBe(0);
	});

	// 6. PI_MEMORY_DIR 退化：如实报告生效位置
	test("degenerate PI_MEMORY_DIR reports the effective env dir", async () => {
		// setup: PI_MEMORY_DIR = custom
		const outcome = await switchMemoryScope("project", project);
		expect(outcome.ok).toBe(true);
		expect(outcome.memoryDir).toBe(custom);
		expect(dailyPath("2026-01-01")).toBe(path.join(custom, "daily", "2026-01-01.md"));
		expect(outcome.unsyncedGlobalEntries).toBe(0); // 源文件 === 生效文件，无可复制
	});

	// 7. 快照刷新钩子
	test("refreshSnapshot hook is called with scope-switch", async () => {
		const reasons: string[] = [];
		const outcome = await switchMemoryScope("project", project, { refreshSnapshot: (r) => reasons.push(r) });
		expect(outcome.ok).toBe(true);
		expect(reasons).toEqual(["scope-switch"]);
	});
});

describe("describeMemoryScope", () => {
	test("reports mode, dir, collection, registry entry and env", async () => {
		// setup: 先 switchMemoryScope("project", ...)
		const status = describeMemoryScope(project);
		expect(status.mode).toBe("project");
		expect(status.memoryDir).toBe(projectMemoryDir);
		expect(status.qmdCollection).toBe(`pi-memory-${dirName}`);
		expect(status.registryEntry?.mode).toBe("project");
		expect(status.envScope).toBeUndefined();
		process.env.PI_MEMORY_SCOPE = "global";
		expect(describeMemoryScope(project).envScope).toBe("global");
	});
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `bun test test/memory-scope-switch.test.ts`
Expected: FAIL（`switchMemoryScope`/`describeMemoryScope` 未导出，测试报"not a function"或 import 为 undefined）——因功能缺失而失败，不是语法错误。

- [ ] **Step 3: 在 `index.ts` 实现**

1. `package.json`：`test` 脚本追加 `test/memory-scope-switch.test.ts`。
2. 模块级新增 `let activeScopeMode: MemoryScope = "global";`；在 `applyMemoryScope` 开头设 `activeScopeMode = mode;`（session_start 与切换共用，恒正确）。
3. 按 Interfaces 块的精确签名实现 `ScopeSwitchOutcome`/`ScopeStatus`/`switchMemoryScope`/`describeMemoryScope`（放在 "Scope application (session start)" 一节附近）。
4. `switchMemoryScope` 行为顺序（已定，勿改）：
   1. `parseScopeEnv(process.env)` 有值 → 返回 `{ ok: false, blockedBy: "env", message: "...PI_MEMORY_SCOPE=<v>...takes precedence..." }`（message 必须含 `PI_MEMORY_SCOPE`）。
   2. `root = resolveProjectRoot(cwd)`；`key = normalizeProjectKey(root)`；`dirName = desired === "project" ? projectDirName(root) : ""`；`registryFile = registryPath(resolveAgentDir())`；`registry = readRegistry(registryFile)`。
   3. **先写 registry**：`writeRegistry(registryFile, setProjectMode(registry, key, desired, dirName))`（写失败让异常抛出，由调用方报告；registry 是事实源，先写保证下次 session_start 自愈）。
   4. `applyMemoryScope(desired, root, desired === "project" ? dirName : undefined)`。
   5. 未同步计数：`source = globalMemoryFile()`；`unsynced = desired === "project" && source !== MEMORY_FILE ? parseMemoryEntries(readFileSafe(source) ?? "").length : 0`（`readFileSafe` 为现有 helper；退化组合 source === MEMORY_FILE → 0）。
   6. `(hooks?.refreshSnapshot ?? ((r: string) => refreshMemorySnapshot(r)))("scope-switch")`。
   7. `await hooks?.ensureQmd?.()`（Task 1 默认无）。
   8. 返回 `{ ok: true, mode: desired, memoryDir: MEMORY_DIR, qmdCollection: qmdCollection(), unsyncedGlobalEntries: unsynced, message: <含模式、目录、未同步提示（unsynced>0 时含条数与迁移途径：让 agent 复制/手动复制/删 registry 记录后终端重跑）> }`。
5. `describeMemoryScope(cwd)`：纯读取——`projectRoot`/`projectKey`（同上解析）、`mode: activeScopeMode`、`memoryDir: MEMORY_DIR`、`qmdCollection: qmdCollection()`、`registryEntry: readRegistry(registryPath(resolveAgentDir())).projects[key]`、`envScope: parseScopeEnv(process.env)`。

- [ ] **Step 4: 运行测试确认通过**

Run: `bun test test/memory-scope-switch.test.ts` → 全过。
Run: `npm test` → **247 过 / 0 败**（239 + 8 新：switchMemoryScope 7 + describeMemoryScope 1）。
Run: `npm run build`、`npm run lint`（lint 仅允许既有的 2 个 useTemplate info）。

- [ ] **Step 5: 提交**

```bash
git add index.ts test/memory-scope-switch.test.ts package.json
git commit -m "feat: add switchMemoryScope/describeMemoryScope core with tests"
```

---

### Task 2: 切换时的 qmd collection 保障

**Files:**
- Modify: `index.ts`
- Test: `test/memory-scope-switch.test.ts`（追加 describe 块）

**Interfaces:**
- Consumes: Task 1 的 `switchMemoryScope(desired, cwd, hooks)`；现有 `detectQmd()`、`checkCollection(name)`、`setupQmdCollection()`、`ensureQmdEmbed()`、`qmdCollection()`、测试钩子 `_setExecFileForTest`/`_resetExecFileForTest`/`_clearQmdStatusCaches`。
- Produces: `export async function ensureQmdForActiveScope(): Promise<void>`（静默、永不抛出）；`switchMemoryScope` 的 `hooks.ensureQmd` 默认值改为它。

- [ ] **Step 1: 写失败测试**（追加到 `test/memory-scope-switch.test.ts`）

stub 模式（仿 scope.test.ts "qmd collection threading"）：`_setExecFileForTest` 记录 `args` 并按命令回复；`_clearQmdStatusCaches()` 在 setup 与 finally 都调用（绕开 detectQmd/checkCollection 的 TTL 缓存）。`checkCollection` 解析 `qmd collection list --json` 的 stdout（字符串数组或 `{name}` 对象数组）。

```ts
describe("qmd ensure on switch", () => {
	test("project switch creates the derived collection when missing", async () => {
		// stub: ["collection","list"]（无 --json）→ cb(null)；["collection","list","--json"] → cb(null, "[]")；其余 → cb(null)
		const outcome = await switchMemoryScope("project", project);
		expect(outcome.ok).toBe(true);
		const add = calls.find((a) => a[0] === "collection" && a[1] === "add");
		expect(add).toBeDefined();
		expect(add![2]).toBe(outcome.memoryDir);                       // 路径 = 项目目录
		expect(add![add!.indexOf("--name") + 1]).toBe(`pi-memory-${dirName}`);
	});

	test("project switch skips add when the collection already exists", async () => {
		// stub --json → cb(null, JSON.stringify([{ name: `pi-memory-${dirName}` }]))
		expect(calls.some((a) => a[0] === "collection" && a[1] === "add")).toBe(false);
	});

	test("qmd unavailable: switch succeeds without collection operations", async () => {
		// stub: ["collection","list"]（无 --json）→ cb(new Error("not found"))；其余不应发生
		const outcome = await switchMemoryScope("project", project);
		expect(outcome.ok).toBe(true);
		expect(calls.some((a) => a[1] === "add" || a[0] === "embed" || a[0] === "context")).toBe(false);
	});

	test("qmd failure during ensure does not fail the switch", async () => {
		// stub: add → cb(new Error("boom"))
		const outcome = await switchMemoryScope("project", project);
		expect(outcome.ok).toBe(true); // qmd 失败不回滚、不报错
	});
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `bun test test/memory-scope-switch.test.ts`
Expected: 新增 4 个 FAIL（当前 `hooks.ensureQmd` 默认无，不会调 qmd；测试 1/2 找不到 add 调用或行为不符）。

- [ ] **Step 3: 实现**

1. `index.ts` 新增：
   ```ts
   /** Ensure the qmd collection for the active scope exists. Silent: never throws,
    *  never prompts; qmd failures must not fail a scope switch. */
   export async function ensureQmdForActiveScope(): Promise<void> {
   	try {
   		if (!(await detectQmd())) return;
   		const hasCollection = await checkCollection(qmdCollection());
   		if (!hasCollection) await setupQmdCollection();
   		ensureQmdEmbed();
   	} catch {
   		// silent by design
   	}
   }
   ```
2. `switchMemoryScope` 的 `hooks.ensureQmd` 默认值：`hooks?.ensureQmd ?? ensureQmdForActiveScope`（替换 Task 1 的 no-op 默认）。

- [ ] **Step 4: 运行测试确认通过**

Run: `bun test test/memory-scope-switch.test.ts` → 全过。
Run: `npm test` → 全绿（251 过 / 0 败）。`npm run build`、`npm run lint` 同 Task 1。

- [ ] **Step 5: 提交**

```bash
git add index.ts test/memory-scope-switch.test.ts
git commit -m "feat: ensure qmd collection when switching memory scope"
```

---

### Task 3: `memory_scope` 工具

**Files:**
- Modify: `index.ts`（default export 内，与其他 7 个工具并列 `pi.registerTool`）
- Test: `test/memory-scope-switch.test.ts`（追加 describe 块）

**Interfaces:**
- Consumes: Task 1 的 `switchMemoryScope`/`describeMemoryScope`；现有 `Type`/`StringEnum`（`@earendil-works/pi-ai`，index.ts 已导入）；工具返回形状 `{ content: [{ type: "text", text }], details: {} }`（仿 memory_read）。
- Produces: 注册名为 `memory_scope` 的工具；测试用本地 mock pi（`registerTool` 捕获）+ `registerExtension(pi)`（default export，从 `../index.ts` 导入）。

- [ ] **Step 1: 写失败测试**

```ts
describe("memory_scope tool", () => {
	// 本地 mock：捕获 registerTool（unit.test.ts 的 createMockPi 不导出，本文件自建同构 mock，
	// 额外捕获 registerCommand 供 Task 4 复用）
	function createSwitchMockPi() {
		const tools: Record<string, any> = {};
		const commands: Record<string, any> = {};
		const pi = {
			registerTool: (t: any) => { tools[t.name] = t; },
			registerCommand: (name: string, opts: any) => { commands[name] = opts; },
			on: () => () => {},
		};
		return { pi, tools, commands };
	}

	test("registers memory_scope with global/project/status actions", () => {
		const { pi, tools } = createSwitchMockPi();
		registerExtension(pi);
		expect(tools.memory_scope).toBeDefined();
		expect(tools.memory_scope.description).toContain("scope");
	});

	test("action=project switches scope and reports the result", async () => {
		// setup: temp HOME + project
		const { pi, tools } = createSwitchMockPi();
		registerExtension(pi);
		const result = await tools.memory_scope.execute(
			"test-id", { action: "project" }, undefined, undefined, { cwd: project },
		);
		expect(result.content[0].text).toContain("project");
		expect(readRegistry(registryPath(resolveAgentDir())).projects[key]?.mode).toBe("project");
		// finally: _resetBaseDir + restoreEnv
	});

	test("action=status reports current scope without changing it", async () => {
		// setup: temp HOME + project（无记录）；execute({ action: "status" }, ctx{cwd: project})
		const text = result.content[0].text;
		expect(text).toContain("global");            // 当前默认 global
		expect(text).toContain(path.join(home, ".pi", "agent", "memory"));
		expect(readRegistry(registryPath(resolveAgentDir())).projects).toEqual({}); // 未改动
	});

	test("action=global updates an existing project record", async () => {
		// setup: 先 switchMemoryScope("project", ...)，再 execute({ action: "global" })
		expect(readRegistry(registryPath(resolveAgentDir())).projects[key]?.mode).toBe("global");
	});
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `bun test test/memory-scope-switch.test.ts`
Expected: 4 个 FAIL（`tools.memory_scope` 未注册，undefined）。

- [ ] **Step 3: 实现**

在 default export 内注册工具（描述文案照抄，agent 何时调用靠它）：

```ts
pi.registerTool({
	name: "memory_scope",
	label: "Memory Scope",
	description: [
		"Change or inspect the memory scope for the current project.",
		"action 'global': use shared global memory; 'project': isolate memory into a per-project directory (registry.json, effective immediately, no content migration); 'status': report the current scope, memory directory, and qmd collection.",
		"Use when the user wants to switch a project between global and isolated memory, or asks which memory mode is active.",
	].join("\n"),
	parameters: Type.Object({
		action: StringEnum(["global", "project", "status"] as const, {
			description: "What to do: switch to 'global'/'project' memory, or inspect with 'status'",
		}),
	}),
	async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
		// status → describeMemoryScope(ctx.cwd) → 文本：
		//   Memory scope: <mode> / Memory directory: <dir> / qmd collection: <coll>
		//   Registry entry: <mode> (dir, chosenAt) 或 "none" / PI_MEMORY_SCOPE: <v> 或 "not set"
		// global/project → await switchMemoryScope(params.action, ctx.cwd)
		//   ok → 文本：Memory scope switched to <mode>. / Memory directory: ... / qmd collection: ...
		//        + unsyncedGlobalEntries>0 时一行："<N> existing global memory entries were not copied.
		//          To migrate: ask me to copy them, copy manually, or remove this project's registry.json
		//          entry and run pi in a terminal to answer the sync prompt."
		//   !ok → 文本：outcome.message
		return { content: [{ type: "text", text }], details: {} };
	},
});
```

同时提取两个模块级文本 helper（Task 4 的指令复用，避免重复）：`formatScopeSwitchText(outcome: ScopeSwitchOutcome): string` 与 `formatScopeStatusText(status: ScopeStatus): string`——工具 execute 内部调用它们；文本必须包含上述信息点（模式、目录、collection、registry 记录、env 状态；未同步提示含条数与迁移途径）。

- [ ] **Step 4: 运行测试确认通过**

Run: `bun test test/memory-scope-switch.test.ts` → 全过；`npm test` → 全绿（255 过 / 0 败）；build/lint 同前。

- [ ] **Step 5: 提交**

```bash
git add index.ts test/memory-scope-switch.test.ts
git commit -m "feat: add memory_scope tool"
```

---

### Task 4: `/memory` 指令

**Files:**
- Modify: `index.ts`（default export 内 `pi.registerCommand`）
- Test: `test/memory-scope-switch.test.ts`（追加 describe 块）

**Interfaces:**
- Consumes: Task 1 核心函数；Task 3 的 `formatScopeSwitchText`/`formatScopeStatusText`（直接复用，勿重写）；`pi.registerCommand(name, { description?, getArgumentCompletions?, handler })`，`handler: (args: string, ctx: { cwd, ui: { notify }, ... }) => Promise<void>`（ExtensionCommandContext 含 cwd/ui/hasUI/mode）。
- Produces: 名为 `memory` 的指令；复用 Task 3 的 `createSwitchMockPi`（已捕获 `commands`）。

- [ ] **Step 1: 写失败测试**

```ts
describe("/memory command", () => {
	const notifyCtx = (project: string, notifications: string[]) => ({
		cwd: project,
		hasUI: true,
		mode: "tui",
		ui: { notify: (m: string) => notifications.push(m) },
	});

	test("registers the memory command with completions", () => {
		const { pi, commands } = createSwitchMockPi();
		registerExtension(pi);
		expect(commands.memory).toBeDefined();
		expect(commands.memory.getArgumentCompletions("p")?.map((i: any) => i.value)).toEqual(["project"]);
		expect(commands.memory.getArgumentCompletions("")?.map((i: any) => i.value)).toEqual(["global", "project", "status"]);
	});

	test("handler project switches and notifies", async () => {
		// setup: temp HOME + project
		const notifications: string[] = [];
		await commands.memory.handler("project", notifyCtx(project, notifications));
		expect(notifications.join("\n")).toContain("project");
		expect(readRegistry(registryPath(resolveAgentDir())).projects[key]?.mode).toBe("project");
	});

	test("handler status notifies current scope", async () => {
		const notifications: string[] = [];
		await commands.memory.handler("status", notifyCtx(project, notifications));
		expect(notifications.join("\n")).toContain("global"); // 默认
	});

	test("handler with no or unknown argument notifies usage", async () => {
		for (const arg of ["", "bogus"]) {
			const notifications: string[] = [];
			await commands.memory.handler(arg, notifyCtx(project, notifications));
			expect(notifications.join("\n")).toContain("/memory");
		}
		expect(readRegistry(registryPath(resolveAgentDir())).projects).toEqual({}); // 未改动
	});
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `bun test test/memory-scope-switch.test.ts`
Expected: 4 个 FAIL（`commands.memory` 未注册）。

- [ ] **Step 3: 实现**

```ts
pi.registerCommand("memory", {
	description: "Switch or inspect this project's memory scope (global/project/status)",
	getArgumentCompletions: (prefix: string) => {
		const all = [
			{ value: "global", label: "global memory (shared)" },
			{ value: "project", label: "project memory (isolated)" },
			{ value: "status", label: "show current scope" },
		];
		const filtered = all.filter((c) => c.value.startsWith(prefix.toLowerCase()));
		return filtered.length > 0 ? filtered : null;
	},
	handler: async (args, ctx) => {
		const arg = args.trim().toLowerCase();
		if (arg !== "global" && arg !== "project" && arg !== "status") {
			ctx.ui.notify("Usage: /memory global | /memory project | /memory status", "info");
			return;
		}
		if (arg === "status") {
			const s = describeMemoryScope(ctx.cwd);
			ctx.ui.notify(formatScopeStatusText(s), "info");
			return;
		}
		const outcome = await switchMemoryScope(arg, ctx.cwd);
		ctx.ui.notify(formatScopeSwitchText(outcome), outcome.ok ? "info" : "warn");
	},
});
```

文本一律走 Task 3 已提取的 `formatScopeSwitchText` / `formatScopeStatusText`，工具与指令输出保证一致。

- [ ] **Step 4: 运行测试确认通过**

Run: `bun test test/memory-scope-switch.test.ts` → 全过；`npm test` → 全绿（259 过 / 0 败）；build/lint 同前。

- [ ] **Step 5: 提交**

```bash
git add index.ts test/memory-scope-switch.test.ts
git commit -m "feat: add /memory command for switching memory scope"
```

---

### Task 5: 文档（README + CHANGELOG）

**Files:**
- Modify: `README.md`（"Per-project memory" 一节）
- Modify: `CHANGELOG.md`（`[Unreleased]` → `### Added`）

**Interfaces:** 无代码依赖；文案须与 Task 3/4 的实际行为一致。

- [ ] **Step 1: README**

在 "Per-project memory" 一节末尾（"The startup prompt is terminal-only..." 段之后）追加 "Switching scope later" 小节，内容要点：
- `/memory global|project|status` 指令与 `memory_scope` 工具（webview 聊天里说"把这个项目切到项目记忆"即可）；
- 立即生效（路径 + qmd collection + 快照刷新）；
- **内容不迁移**：旧目录原样保留；未同步条数会提示，迁移途径 = 让 agent 复制 / 手动复制 / 删 registry 记录后终端重跑；
- `PI_MEMORY_SCOPE` 设置时切换被拒绝（env 优先）。

- [ ] **Step 2: CHANGELOG**

`[Unreleased]` 下新增 `### Added` 条目：memory_scope 工具 + /memory 指令 + 语义摘要（立即生效、零迁移、env 守卫）。

- [ ] **Step 3: 验证**

Run: `npm test` → 全绿；`npm run build` → 无错；`npm run lint` → 仅既有 2 个 info。

- [ ] **Step 4: 提交**

```bash
git add README.md CHANGELOG.md
git commit -m "docs: document memory scope switching"
```

---

## 完成后（整体验证，不单独提交）

1. `npm test` 全绿（预期 259 过 / 0 败）；`npm run build`；`npm run lint`。
2. 手动冒烟（可选，仿 `scripts/rpc-smoke.cjs` 模式）：RPC 模式下工具可被调用且切换生效；TUI 里 `/memory status` 正常。
3. 每日日志记录本次变更（AGENTS.md 要求）。
4. 分支保持 `per-project-memory`，是否合并 main 由用户决定。