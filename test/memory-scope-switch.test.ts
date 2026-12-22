/**
 * Unit tests for the memory-scope switch core (switchMemoryScope / describeMemoryScope).
 *
 * Run: bun test test/memory-scope-switch.test.ts
 *
 * Uses temp directories for all file I/O — does not touch real memory files.
 */

import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as memIndex from "../index.ts";
import {
	_resetBaseDir,
	_resetScopeStateForTest,
	dailyPath,
	globalMemoryFile,
	normalizeProjectKey,
	projectDirName,
	readRegistry,
	registryPath,
	resolveAgentDir,
	resolveProjectRoot,
} from "../index.ts";

// RED-phase indirection: a named import of a not-yet-existing export would be a
// link-time SyntaxError; namespace access yields undefined until it exists.
const switchMemoryScope = (memIndex as any).switchMemoryScope as (
	desired: "global" | "project",
	cwd: string,
	hooks?: { refreshSnapshot?: (reason: string) => void; ensureQmd?: () => Promise<void> },
) => Promise<any>;
const describeMemoryScope = (memIndex as any).describeMemoryScope as (cwd: string) => any;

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
