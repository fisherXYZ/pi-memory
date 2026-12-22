/**
 * Unit tests for the memory-scope switch feature (core functions, qmd ensure,
 * memory_scope tool, /memory command).
 *
 * Run: bun test test/memory-scope-switch.test.ts
 *
 * Uses temp directories for all file I/O — does not touch real memory files.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import registerExtension, {
	_clearQmdStatusCaches,
	_resetBaseDir,
	_resetExecFileForTest,
	_resetScopeStateForTest,
	_setExecFileForTest,
	dailyPath,
	describeMemoryScope,
	globalMemoryFile,
	normalizeProjectKey,
	projectDirName,
	readRegistry,
	registryPath,
	resolveAgentDir,
	resolveProjectRoot,
	switchMemoryScope,
} from "../index.ts";

// Local mock capturing registerTool/registerCommand (unit.test.ts's createMockPi
// is not exported); shared by the tool and command test blocks.
function createSwitchMockPi() {
	const tools: Record<string, any> = {};
	const commands: Record<string, any> = {};
	const pi = {
		registerTool: (t: any) => {
			tools[t.name] = t;
		},
		registerCommand: (name: string, opts: any) => {
			commands[name] = opts;
		},
		on: () => () => {},
	};
	return { pi, tools, commands };
}

// File-level isolation: make qmd unavailable by default so no test can ever
// reach the real qmd binary (the core functions probe it via ensureQmd).
// Task 2's tests install their own stub per-test, overriding this one.
beforeEach(() => {
	_clearQmdStatusCaches();
	_setExecFileForTest(((
		_file: string,
		_args: string[],
		_opts: unknown,
		cb: (err: Error | null, stdout: string, stderr: string) => void,
	) => {
		cb(new Error("qmd stubbed out for test isolation"), "", "");
	}) as any);
});

afterEach(() => {
	_resetExecFileForTest();
	_clearQmdStatusCaches();
});

function makeTempDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "pi-mem-switch-"));
}

function makeProjectDir(): string {
	const project = makeTempDir();
	fs.mkdirSync(path.join(project, ".git")); // anchor the project root
	return project;
}

let savedHome: string | undefined;
let savedMemDir: string | undefined;
let savedScope: string | undefined;

function setupTempEnv(): { home: string; project: string } {
	savedHome = process.env.HOME;
	savedMemDir = process.env.PI_MEMORY_DIR;
	savedScope = process.env.PI_MEMORY_SCOPE;
	const home = makeTempDir();
	process.env.HOME = home;
	delete process.env.PI_MEMORY_DIR;
	delete process.env.PI_MEMORY_SCOPE;
	// Sync derived module state (MEMORY_DIR etc.) with the new env — tests that
	// don't go through applyMemoryScope would otherwise read import-time paths.
	_resetBaseDir();
	return { home, project: makeProjectDir() };
}

function restoreEnv() {
	if (savedHome === undefined) delete process.env.HOME;
	else process.env.HOME = savedHome;
	if (savedMemDir === undefined) delete process.env.PI_MEMORY_DIR;
	else process.env.PI_MEMORY_DIR = savedMemDir;
	if (savedScope === undefined) delete process.env.PI_MEMORY_SCOPE;
	else process.env.PI_MEMORY_SCOPE = savedScope;
	_resetBaseDir();
	_resetScopeStateForTest();
}

describe("switchMemoryScope", () => {
	test("refuses to switch when PI_MEMORY_SCOPE is set", async () => {
		const { project } = setupTempEnv();
		process.env.PI_MEMORY_SCOPE = "global";
		try {
			const outcome = await switchMemoryScope("project", project);
			expect(outcome.ok).toBe(false);
			expect(outcome.blockedBy).toBe("env");
			expect(outcome.message).toContain("PI_MEMORY_SCOPE");
			expect(readRegistry(registryPath(resolveAgentDir())).projects).toEqual({});
		} finally {
			restoreEnv();
		}
	});

	test("switching to project writes the registry and switches memory paths", async () => {
		const { home, project } = setupTempEnv();
		try {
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
		} finally {
			restoreEnv();
		}
	});

	test("switching back to global resets paths and updates the registry", async () => {
		const { home, project } = setupTempEnv();
		try {
			const switched = await switchMemoryScope("project", project);
			expect(switched.ok).toBe(true);
			// preserved-content evidence in the project dir
			fs.writeFileSync(path.join(switched.memoryDir!, "daily", "2026-01-01.md"), "keep me\n", "utf-8");
			const key = normalizeProjectKey(resolveProjectRoot(project));

			const outcome = await switchMemoryScope("global", project);
			expect(outcome.ok).toBe(true);
			expect(outcome.mode).toBe("global");
			expect(outcome.memoryDir).toBe(path.join(home, ".pi", "agent", "memory"));
			expect(outcome.qmdCollection).toBe("pi-memory");
			expect(dailyPath("2026-01-01")).toBe(path.join(home, ".pi", "agent", "memory", "daily", "2026-01-01.md"));
			expect(readRegistry(registryPath(resolveAgentDir())).projects[key]?.mode).toBe("global");
			// project dir content preserved (no migration, no deletion)
			expect(fs.readFileSync(path.join(switched.memoryDir!, "daily", "2026-01-01.md"), "utf-8")).toBe("keep me\n");
		} finally {
			restoreEnv();
		}
	});

	test("first switch to project reports unsynced global entries without copying them", async () => {
		const { home, project } = setupTempEnv();
		try {
			const globalFile = globalMemoryFile();
			fs.mkdirSync(path.dirname(globalFile), { recursive: true });
			const originalContent = "<!-- a -->\nentry one\n\n<!-- b -->\nentry two\n\n<!-- c -->\nentry three\n";
			fs.writeFileSync(globalFile, originalContent, "utf-8");

			const outcome = await switchMemoryScope("project", project);
			expect(outcome.ok).toBe(true);
			expect(outcome.unsyncedGlobalEntries).toBe(3);
			expect(outcome.message).toContain("3");
			// global file byte-identical; project MEMORY.md not created
			expect(fs.readFileSync(globalFile, "utf-8")).toBe(originalContent);
			const projectDir = path.join(
				home,
				".pi",
				"agent",
				"memory",
				"projects",
				projectDirName(resolveProjectRoot(project)),
			);
			expect(fs.existsSync(path.join(projectDir, "MEMORY.md"))).toBe(false);
		} finally {
			restoreEnv();
		}
	});

	test("switch to project without global entries reports zero unsynced", async () => {
		const { project } = setupTempEnv();
		try {
			const outcome = await switchMemoryScope("project", project);
			expect(outcome.ok).toBe(true);
			expect(outcome.unsyncedGlobalEntries).toBe(0);
		} finally {
			restoreEnv();
		}
	});

	test("degenerate PI_MEMORY_DIR reports the effective env dir", async () => {
		const { project } = setupTempEnv();
		const custom = makeTempDir();
		process.env.PI_MEMORY_DIR = custom;
		try {
			const outcome = await switchMemoryScope("project", project);
			expect(outcome.ok).toBe(true);
			expect(outcome.memoryDir).toBe(custom);
			expect(dailyPath("2026-01-01")).toBe(path.join(custom, "daily", "2026-01-01.md"));
			expect(outcome.unsyncedGlobalEntries).toBe(0); // source === effective file, nothing to copy
		} finally {
			restoreEnv();
		}
	});

	test("switching back to global respects PI_MEMORY_DIR", async () => {
		const { project } = setupTempEnv();
		const custom = makeTempDir();
		process.env.PI_MEMORY_DIR = custom;
		try {
			// degenerate project switch: the env dir is the effective location
			const toProject = await switchMemoryScope("project", project);
			expect(toProject.ok).toBe(true);
			expect(toProject.memoryDir).toBe(custom);
			// switch back: still the env dir (PI_MEMORY_DIR pins storage for everyone),
			// with the default collection name
			const toGlobal = await switchMemoryScope("global", project);
			expect(toGlobal.ok).toBe(true);
			expect(toGlobal.memoryDir).toBe(custom);
			expect(toGlobal.qmdCollection).toBe("pi-memory");
			expect(dailyPath("2026-01-01")).toBe(path.join(custom, "daily", "2026-01-01.md"));
		} finally {
			restoreEnv();
		}
	});

	test("refreshSnapshot hook is called with scope-switch", async () => {
		const { project } = setupTempEnv();
		try {
			const reasons: string[] = [];
			const outcome = await switchMemoryScope("project", project, { refreshSnapshot: (r) => reasons.push(r) });
			expect(outcome.ok).toBe(true);
			expect(reasons).toEqual(["scope-switch"]);
		} finally {
			restoreEnv();
		}
	});
});

describe("describeMemoryScope", () => {
	test("reports mode, dir, collection, registry entry and env", async () => {
		const { home, project } = setupTempEnv();
		try {
			const switched = await switchMemoryScope("project", project);
			expect(switched.ok).toBe(true);
			const dirName = projectDirName(resolveProjectRoot(project));
			const status = describeMemoryScope(project);
			expect(status.mode).toBe("project");
			expect(status.memoryDir).toBe(path.join(home, ".pi", "agent", "memory", "projects", dirName));
			expect(status.qmdCollection).toBe(`pi-memory-${dirName}`);
			expect(status.registryEntry?.mode).toBe("project");
			expect(status.envScope).toBeUndefined();
			process.env.PI_MEMORY_SCOPE = "global";
			expect(describeMemoryScope(project).envScope).toBe("global");
		} finally {
			restoreEnv();
		}
	});
});

describe("qmd ensure on switch", () => {
	function stubQmd(handler: (args: string[]) => { err: Error | null; stdout?: string }): string[][] {
		const calls: string[][] = [];
		_setExecFileForTest(((
			_file: string,
			args: string[],
			_opts: unknown,
			cb: (err: Error | null, stdout: string, stderr: string) => void,
		) => {
			calls.push(args);
			const { err, stdout } = handler(args);
			cb(err, stdout ?? "", "");
		}) as any);
		return calls;
	}

	// The file-level beforeEach stubs qmd unavailable; stubQmd below replaces it per-test.
	test("project switch creates the derived collection when missing", async () => {
		const { project } = setupTempEnv();
		try {
			const calls = stubQmd((args) => {
				if (args[0] === "collection" && args[1] === "list" && args[2] === "--json")
					return { err: null, stdout: "[]" };
				return { err: null };
			});
			const outcome = await switchMemoryScope("project", project);
			expect(outcome.ok).toBe(true);
			const add = calls.find((a) => a[0] === "collection" && a[1] === "add");
			expect(add).toBeDefined();
			expect(add![2]).toBe(outcome.memoryDir); // path = project memory dir
			const dirName = projectDirName(resolveProjectRoot(project));
			expect(add![add!.indexOf("--name") + 1]).toBe(`pi-memory-${dirName}`);
		} finally {
			restoreEnv();
		}
	});

	test("project switch skips add when the collection already exists", async () => {
		const { project } = setupTempEnv();
		try {
			const dirName = projectDirName(resolveProjectRoot(project));
			const calls = stubQmd((args) => {
				if (args[0] === "collection" && args[1] === "list" && args[2] === "--json") {
					return { err: null, stdout: JSON.stringify([{ name: `pi-memory-${dirName}` }]) };
				}
				return { err: null };
			});
			const outcome = await switchMemoryScope("project", project);
			expect(outcome.ok).toBe(true);
			// must consult the collection list, and must not add when it exists
			expect(calls.some((a) => a[0] === "collection" && a[1] === "list" && a[2] === "--json")).toBe(true);
			expect(calls.some((a) => a[0] === "collection" && a[1] === "add")).toBe(false);
		} finally {
			restoreEnv();
		}
	});

	test("qmd unavailable: switch succeeds without collection operations", async () => {
		const { project } = setupTempEnv();
		try {
			const calls = stubQmd((args) => {
				if (args[0] === "collection" && args[1] === "list" && args[2] !== "--json")
					return { err: new Error("not found") };
				return { err: null };
			});
			const outcome = await switchMemoryScope("project", project);
			expect(outcome.ok).toBe(true);
			// must probe availability, but skip all collection/embed/context operations
			expect(calls.some((a) => a[0] === "collection" && a[1] === "list")).toBe(true);
			expect(calls.some((a) => a[1] === "add" || a[0] === "embed" || a[0] === "context")).toBe(false);
		} finally {
			restoreEnv();
		}
	});

	test("qmd failure during ensure does not fail the switch", async () => {
		const { project } = setupTempEnv();
		try {
			const calls = stubQmd((args) => {
				if (args[0] === "collection" && args[1] === "list" && args[2] === "--json")
					return { err: null, stdout: "[]" };
				if (args[0] === "collection" && args[1] === "add") return { err: new Error("boom") };
				return { err: null };
			});
			const outcome = await switchMemoryScope("project", project);
			// add was attempted (collection missing per stub), but its failure must not fail the switch
			expect(calls.some((a) => a[0] === "collection" && a[1] === "add")).toBe(true);
			expect(outcome.ok).toBe(true);
		} finally {
			restoreEnv();
		}
	});
});

describe("memory_scope tool", () => {
	test("registers memory_scope with global/project/status actions", () => {
		const { pi, tools } = createSwitchMockPi();
		registerExtension(pi);
		expect(tools.memory_scope).toBeDefined();
		expect(tools.memory_scope.description).toContain("scope");
	});

	test("action=project switches scope and reports the result", async () => {
		const { home, project } = setupTempEnv();
		try {
			const { pi, tools } = createSwitchMockPi();
			registerExtension(pi);
			const result = await tools.memory_scope.execute("test-id", { action: "project" }, undefined, undefined, {
				cwd: project,
			});
			expect(result.content[0].text).toContain("project");
			expect(result.content[0].text).toContain(path.join(home, ".pi", "agent", "memory", "projects"));
			const key = normalizeProjectKey(resolveProjectRoot(project));
			expect(readRegistry(registryPath(resolveAgentDir())).projects[key]?.mode).toBe("project");
		} finally {
			restoreEnv();
		}
	});

	test("action=status reports current scope without changing it", async () => {
		const { home, project } = setupTempEnv();
		try {
			const { pi, tools } = createSwitchMockPi();
			registerExtension(pi);
			const result = await tools.memory_scope.execute("test-id", { action: "status" }, undefined, undefined, {
				cwd: project,
			});
			const text = result.content[0].text;
			expect(text).toContain("global"); // current default
			expect(text).toContain(path.join(home, ".pi", "agent", "memory"));
			expect(readRegistry(registryPath(resolveAgentDir())).projects).toEqual({}); // untouched
		} finally {
			restoreEnv();
		}
	});

	test("action=global updates an existing project record", async () => {
		const { project } = setupTempEnv();
		try {
			const switched = await switchMemoryScope("project", project);
			expect(switched.ok).toBe(true);
			const { pi, tools } = createSwitchMockPi();
			registerExtension(pi);
			await tools.memory_scope.execute("test-id", { action: "global" }, undefined, undefined, { cwd: project });
			const key = normalizeProjectKey(resolveProjectRoot(project));
			expect(readRegistry(registryPath(resolveAgentDir())).projects[key]?.mode).toBe("global");
		} finally {
			restoreEnv();
		}
	});
});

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
		expect(commands.memory.getArgumentCompletions("")?.map((i: any) => i.value)).toEqual([
			"global",
			"project",
			"status",
		]);
	});

	test("handler project switches and notifies", async () => {
		const { project } = setupTempEnv();
		try {
			const { pi, commands } = createSwitchMockPi();
			registerExtension(pi);
			const notifications: string[] = [];
			await commands.memory.handler("project", notifyCtx(project, notifications));
			expect(notifications.join("\n")).toContain("project");
			const key = normalizeProjectKey(resolveProjectRoot(project));
			expect(readRegistry(registryPath(resolveAgentDir())).projects[key]?.mode).toBe("project");
		} finally {
			restoreEnv();
		}
	});

	test("handler status notifies current scope", async () => {
		const { project } = setupTempEnv();
		try {
			const { pi, commands } = createSwitchMockPi();
			registerExtension(pi);
			const notifications: string[] = [];
			await commands.memory.handler("status", notifyCtx(project, notifications));
			expect(notifications.join("\n")).toContain("global");
		} finally {
			restoreEnv();
		}
	});

	test("handler with no or unknown argument notifies usage", async () => {
		const { project } = setupTempEnv();
		try {
			const { pi, commands } = createSwitchMockPi();
			registerExtension(pi);
			for (const arg of ["", "bogus"]) {
				const notifications: string[] = [];
				await commands.memory.handler(arg, notifyCtx(project, notifications));
				expect(notifications.join("\n")).toContain("/memory");
			}
			expect(readRegistry(registryPath(resolveAgentDir())).projects).toEqual({});
		} finally {
			restoreEnv();
		}
	});
});
