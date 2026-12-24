/**
 * Unit tests for per-project memory scope helpers.
 *
 * Run:   bun test test/scope.test.ts
 *
 * Uses temp directories for all file I/O — does not touch real memory files.
 */

import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
	_resetBaseDir,
	_resetExecFileForTest,
	_setExecFileForTest,
	appendEntriesToFile,
	applyMemoryScope,
	dailyPath,
	decideScope,
	deriveQmdCollectionName,
	formatSyncedEntries,
	globalMemoryFile,
	normalizeProjectKey,
	parseMemoryEntries,
	parseScopeEnv,
	projectDirName,
	qmdCollection,
	type Registry,
	type RegistryEntry,
	readRegistry,
	registryPath,
	resolveAgentDir,
	resolveAndApplyScope,
	resolveProjectRoot,
	SCOPE_PROMPT_OPTIONS,
	setProjectMode,
	setupQmdCollection,
	writeRegistry,
} from "../index.ts";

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

describe("resolveAgentDir", () => {
	test("derives <home>/.pi/agent from HOME", () => {
		expect(resolveAgentDir({ HOME: "/home/x" })).toBe(path.join("/home/x", ".pi", "agent"));
	});
	test("falls back to USERPROFILE when HOME is unset", () => {
		expect(resolveAgentDir({ USERPROFILE: path.join("Users", "runner") })).toBe(
			path.join(path.join("Users", "runner"), ".pi", "agent"),
		);
	});
	test("is unaffected by PI_MEMORY_DIR (registry location stays stable)", () => {
		expect(resolveAgentDir({ HOME: "/home/x", PI_MEMORY_DIR: "/custom" })).toBe(resolveAgentDir({ HOME: "/home/x" }));
	});
});

describe("registry", () => {
	test("registryPath points under the memory dir with forward slashes", () => {
		expect(registryPath("/home/x/.pi/agent")).toBe("/home/x/.pi/agent/memory/projects/registry.json");
	});
	test("readRegistry on missing or corrupt file returns empty", () => {
		expect(readRegistry("/nonexistent/registry.json")).toEqual({ projects: {} });
		const dir = makeTempDir();
		const file = path.join(dir, "registry.json");
		fs.writeFileSync(file, "{ broken json");
		expect(readRegistry(file)).toEqual({ projects: {} });
	});
	test("readRegistry ignores invalid entries", () => {
		const dir = makeTempDir();
		const file = path.join(dir, "registry.json");
		fs.writeFileSync(
			file,
			JSON.stringify({
				projects: { "c:/a": { mode: "project", dir: 42 }, "c:/b": { mode: "global", dir: "b-12345678" } },
			}),
		);
		const reg = readRegistry(file);
		expect(reg.projects["c:/b"]?.mode).toBe("global");
		expect(reg.projects["c:/a"]).toBeUndefined();
	});
	test("writeRegistry then readRegistry roundtrips", () => {
		const dir = makeTempDir();
		const file = path.join(dir, "sub", "registry.json");
		const reg: Registry = {
			projects: { "c:/a": { mode: "project", dir: "a-12345678", chosenAt: "2026-12-22T00:00:00.000Z" } },
		};
		writeRegistry(file, reg);
		expect(readRegistry(file)).toEqual(reg);
	});
	test("writeRegistry leaves no temp file behind and cleans up on rename failure", () => {
		const dir = makeTempDir();
		const file = path.join(dir, "registry.json");
		writeRegistry(file, { projects: {} });
		expect(fs.readdirSync(dir)).toEqual(["registry.json"]);
		const blocked = path.join(dir, "blocked");
		fs.mkdirSync(blocked);
		expect(() => writeRegistry(blocked, { projects: {} })).toThrow();
		expect(fs.readdirSync(dir)).toEqual(["blocked", "registry.json"]);
	});
	test("setProjectMode returns a new registry without mutating the input", () => {
		const reg: Registry = { projects: { "c:/old": { mode: "global", dir: "old-1", chosenAt: "t" } } };
		const next = setProjectMode(reg, "c:/new", "project", "new-2");
		expect(next).not.toBe(reg);
		expect(reg.projects["c:/new"]).toBeUndefined();
		expect(next.projects["c:/new"].mode).toBe("project");
		expect(next.projects["c:/new"].chosenAt).toBeTruthy();
	});
});

describe("parseScopeEnv", () => {
	test("accepts only global and project", () => {
		expect(parseScopeEnv({ PI_MEMORY_SCOPE: "global" })).toBe("global");
		expect(parseScopeEnv({ PI_MEMORY_SCOPE: "project" })).toBe("project");
		expect(parseScopeEnv({ PI_MEMORY_SCOPE: "yes" })).toBeUndefined();
		expect(parseScopeEnv({})).toBeUndefined();
	});
});

describe("decideScope", () => {
	const entry: RegistryEntry = { mode: "project", dir: "d", chosenAt: "t" };
	test("env wins and is not persisted", () => {
		expect(decideScope({ envScope: "project", entry, mode: "tui" })).toEqual({
			mode: "project",
			source: "env",
			persist: false,
		});
	});
	test("registry entry wins over headless fallback", () => {
		expect(decideScope({ entry, mode: "rpc" })).toEqual({
			mode: "project",
			source: "registry",
			persist: false,
		});
	});
	test("headless rpc unknown project falls back to project and persists", () => {
		// pi-webview / IDE companions are interactive: persist the default so a
		// terminal session opened later agrees and stops prompting.
		expect(decideScope({ mode: "rpc" })).toEqual({ mode: "project", source: "headless", persist: true });
	});
	test("headless print/json unknown project falls back to project without persisting", () => {
		// `pi -p` is one-shot and must not write the registry.
		expect(decideScope({ mode: "print" })).toEqual({ mode: "project", source: "headless", persist: false });
		expect(decideScope({ mode: "json" })).toEqual({ mode: "project", source: "headless", persist: false });
	});
	test("tui unknown project prompts", () => {
		const d = decideScope({ mode: "tui" });
		expect(d.source).toBe("prompt");
		expect(d.mode).toBeUndefined();
	});
});

describe("parseMemoryEntries", () => {
	test("splits on marker lines and keeps text without markers", () => {
		const content = [
			"<!-- 2026-12-22 10:19:05 [abc] -->",
			"#preference first entry",
			"",
			"<!-- 2026-12-22 11:00:14 [def] -->",
			"#decision second entry",
		].join("\n");
		const entries = parseMemoryEntries(content);
		expect(entries.length).toBe(2);
		expect(entries[0].marker).toBe("<!-- 2026-12-22 10:19:05 [abc] -->");
		expect(entries[0].text).toBe("#preference first entry");
		expect(entries[1].text).toBe("#decision second entry");
	});
	test("treats leading text before the first marker as one entry", () => {
		const entries = parseMemoryEntries("loose preamble\n\n<!-- m -->\nbody");
		expect(entries.length).toBe(2);
		expect(entries[0].marker).toBe("");
		expect(entries[0].text).toBe("loose preamble");
	});
	test("returns empty for empty content and skips empty entries", () => {
		expect(parseMemoryEntries("")).toEqual([]);
		expect(parseMemoryEntries("   \n  ")).toEqual([]);
		expect(parseMemoryEntries("<!-- m -->\n\n<!-- n2 -->\nreal")).toEqual([{ marker: "<!-- n2 -->", text: "real" }]);
	});
});

describe("formatSyncedEntries / appendEntriesToFile", () => {
	test("roundtrips through format", () => {
		const entries = [{ marker: "<!-- m -->", text: "body" }];
		expect(formatSyncedEntries(entries)).toBe("<!-- m -->\nbody\n");
	});
	test("append creates the file when missing", () => {
		const dir = makeTempDir();
		const file = path.join(dir, "sub", "MEMORY.md");
		const n = appendEntriesToFile(file, [{ marker: "<!-- m -->", text: "body" }]);
		expect(n).toBe(1);
		expect(fs.readFileSync(file, "utf-8")).toBe("<!-- m -->\nbody\n");
	});
	test("append separates from existing target content", () => {
		const dir = makeTempDir();
		const file = path.join(dir, "MEMORY.md");
		fs.writeFileSync(file, "old content\n", "utf-8");
		appendEntriesToFile(file, [{ marker: "<!-- m -->", text: "new" }]);
		expect(fs.readFileSync(file, "utf-8")).toBe("old content\n\n<!-- m -->\nnew\n");
	});
	test("append copies entries without touching a separate source file", () => {
		const dir = makeTempDir();
		const source = path.join(dir, "global-MEMORY.md");
		const target = path.join(dir, "project", "MEMORY.md");
		const content = "<!-- m1 -->\nentry one\n\n<!-- m2 -->\nentry two\n";
		fs.writeFileSync(source, content, "utf-8");
		const entries = parseMemoryEntries(content);
		const n = appendEntriesToFile(target, entries);
		expect(n).toBe(2);
		expect(fs.readFileSync(source, "utf-8")).toBe(content);
		expect(fs.readFileSync(target, "utf-8")).toBe(content);
	});
});

describe("deriveQmdCollectionName", () => {
	test("global mode keeps the default collection name", () => {
		expect(deriveQmdCollectionName("global")).toBe("pi-memory");
		expect(qmdCollection()).toBe("pi-memory");
	});
	test("project mode derives from dirName", () => {
		expect(deriveQmdCollectionName("project", "pi-memory-a1b2c3d4")).toBe("pi-memory-pi-memory-a1b2c3d4");
	});
	test("project mode sanitizes unsafe characters and keeps the hash suffix", () => {
		// "my proj-中文-a1b2c3d4": space → -, 中 → -, 文 → - (existing dashes kept)
		expect(deriveQmdCollectionName("project", "my proj-中文-a1b2c3d4")).toBe("pi-memory-my-proj----a1b2c3d4");
	});
	test("project mode without dirName falls back to the default name", () => {
		expect(deriveQmdCollectionName("project")).toBe("pi-memory");
	});
});

describe("qmd collection threading", () => {
	test("setupQmdCollection uses the active collection name in global mode", async () => {
		const calls: string[][] = [];
		_setExecFileForTest(((_file: string, args: string[], _opts: any, cb: any) => {
			calls.push(args);
			cb(null, "", "");
		}) as any);
		try {
			await setupQmdCollection();
			const addCall = calls.find((a) => a[0] === "collection" && a[1] === "add");
			expect(addCall).toBeDefined();
			expect(addCall![addCall!.indexOf("--name") + 1]).toBe("pi-memory");
			// every context add also references the active collection
			const ctxCalls = calls.filter((a) => a[0] === "context" && a[1] === "add");
			expect(ctxCalls.length).toBeGreaterThan(0);
			for (const a of ctxCalls) {
				expect(a[a.indexOf("-c") + 1]).toBe("pi-memory");
			}
		} finally {
			_resetExecFileForTest();
		}
	});
});

describe("applyMemoryScope", () => {
	let savedHome: string | undefined;
	let savedMemDir: string | undefined;

	function restoreEnv() {
		if (savedHome === undefined) delete process.env.HOME;
		else process.env.HOME = savedHome;
		if (savedMemDir === undefined) delete process.env.PI_MEMORY_DIR;
		else process.env.PI_MEMORY_DIR = savedMemDir;
	}

	test("project mode places memory under the default agent dir with a derived collection", () => {
		savedHome = process.env.HOME;
		savedMemDir = process.env.PI_MEMORY_DIR;
		const home = makeTempDir();
		process.env.HOME = home;
		delete process.env.PI_MEMORY_DIR;
		try {
			applyMemoryScope("project", path.join(home, "proj"), "proj-12345678");
			expect(dailyPath("2026-01-01")).toBe(
				path.join(home, ".pi", "agent", "memory", "projects", "proj-12345678", "daily", "2026-01-01.md"),
			);
			expect(qmdCollection()).toBe("pi-memory-proj-12345678");
		} finally {
			_resetBaseDir();
			restoreEnv();
		}
	});

	test("project mode derives the dir name from the project root when not given", () => {
		savedHome = process.env.HOME;
		savedMemDir = process.env.PI_MEMORY_DIR;
		const home = makeTempDir();
		process.env.HOME = home;
		delete process.env.PI_MEMORY_DIR;
		const root = path.join(home, "work", "myproj");
		try {
			applyMemoryScope("project", root);
			expect(dailyPath("2026-01-01")).toContain(path.join("projects", projectDirName(root)));
		} finally {
			_resetBaseDir();
			restoreEnv();
		}
	});

	test("project mode with PI_MEMORY_DIR set falls back to the env dir (degenerate)", () => {
		savedHome = process.env.HOME;
		savedMemDir = process.env.PI_MEMORY_DIR;
		const custom = makeTempDir();
		process.env.PI_MEMORY_DIR = custom;
		try {
			applyMemoryScope("project", "c:/whatever");
			expect(dailyPath("2026-01-01")).toBe(path.join(custom, "daily", "2026-01-01.md"));
			expect(qmdCollection()).toBe("pi-memory");
		} finally {
			_resetBaseDir();
			restoreEnv();
		}
	});

	test("global mode resets to the default location and collection name", () => {
		savedHome = process.env.HOME;
		savedMemDir = process.env.PI_MEMORY_DIR;
		const home = makeTempDir();
		process.env.HOME = home;
		delete process.env.PI_MEMORY_DIR;
		try {
			applyMemoryScope("project", path.join(home, "proj"), "proj-12345678");
			applyMemoryScope("global");
			expect(dailyPath("2026-01-01")).toBe(path.join(home, ".pi", "agent", "memory", "daily", "2026-01-01.md"));
			expect(qmdCollection()).toBe("pi-memory");
		} finally {
			_resetBaseDir();
			restoreEnv();
		}
	});
});

describe("globalMemoryFile", () => {
	test("follows PI_MEMORY_DIR and ignores the current scope", () => {
		const savedMemDir = process.env.PI_MEMORY_DIR;
		const custom = makeTempDir();
		process.env.PI_MEMORY_DIR = custom;
		try {
			expect(globalMemoryFile()).toBe(path.join(custom, "MEMORY.md"));
		} finally {
			if (savedMemDir === undefined) delete process.env.PI_MEMORY_DIR;
			else process.env.PI_MEMORY_DIR = savedMemDir;
		}
	});
});

describe("resolveAndApplyScope mode gating", () => {
	let savedHome: string | undefined;
	let savedMemDir: string | undefined;
	let savedScopeEnv: string | undefined;

	function restoreEnv() {
		if (savedHome === undefined) delete process.env.HOME;
		else process.env.HOME = savedHome;
		if (savedMemDir === undefined) delete process.env.PI_MEMORY_DIR;
		else process.env.PI_MEMORY_DIR = savedMemDir;
		if (savedScopeEnv === undefined) delete process.env.PI_MEMORY_SCOPE;
		else process.env.PI_MEMORY_SCOPE = savedScopeEnv;
	}

	function setupTempHome(): string {
		savedHome = process.env.HOME;
		savedMemDir = process.env.PI_MEMORY_DIR;
		savedScopeEnv = process.env.PI_MEMORY_SCOPE;
		const home = makeTempDir();
		process.env.HOME = home;
		delete process.env.PI_MEMORY_DIR;
		delete process.env.PI_MEMORY_SCOPE;
		return home;
	}

	function makeProjectDir(): string {
		const project = makeTempDir();
		// Anchor the project root so resolveProjectRoot stops here.
		fs.mkdirSync(path.join(project, ".git"));
		return project;
	}

	function fakeCtx(
		cwd: string,
		mode: string,
		selectImpl?: (title: string, options: readonly string[]) => Promise<string | undefined>,
	) {
		const calls: string[] = [];
		const ctx = {
			// RPC mode is dialog-capable per pi's ExtensionContext (hasUI true).
			cwd,
			hasUI: true,
			mode,
			ui: {
				select: async (title: string, options: string[]) => {
					calls.push("select");
					return selectImpl ? selectImpl(title, options) : undefined;
				},
				confirm: async () => {
					calls.push("confirm");
					return false;
				},
			},
		};
		return { ctx, calls };
	}

	test("rpc mode never prompts, falls back to project, and persists the default", async () => {
		const home = setupTempHome();
		const project = makeProjectDir();
		try {
			const { ctx, calls } = fakeCtx(project, "rpc");
			await resolveAndApplyScope(ctx);
			// pi-webview runs pi with --mode rpc: hasUI is true there, but the
			// webview cannot answer extension_ui_request during startup and would
			// never reply, blocking session_start forever. No select may be issued,
			// and no confirm either (global-entry sync is only for explicit choices).
			expect(calls).toEqual([]);
			// The headless fallback defaults to PROJECT (isolated per-project dir),
			// not the shared global memory.
			const root = resolveProjectRoot(project);
			expect(dailyPath("2026-01-01")).toBe(
				path.join(home, ".pi", "agent", "memory", "projects", projectDirName(root), "daily", "2026-01-01.md"),
			);
			// RPC is interactive, so the default IS persisted: a terminal session
			// opened later finds the record and stops prompting.
			const key = normalizeProjectKey(root);
			const registry = readRegistry(registryPath(resolveAgentDir()));
			expect(registry.projects[key]?.mode).toBe("project");
			expect(registry.projects[key]?.dir).toBe(projectDirName(root));
		} finally {
			_resetBaseDir();
			restoreEnv();
		}
	});

	test("print/json mode (pi -p) falls back to project without persisting", async () => {
		const home = setupTempHome();
		const project = makeProjectDir();
		try {
			const { ctx, calls } = fakeCtx(project, "print");
			await resolveAndApplyScope(ctx);
			// One-shot print mode: no prompt, project default, no registry write.
			expect(calls).toEqual([]);
			const root = resolveProjectRoot(project);
			expect(dailyPath("2026-01-01")).toBe(
				path.join(home, ".pi", "agent", "memory", "projects", projectDirName(root), "daily", "2026-01-01.md"),
			);
			const registry = readRegistry(registryPath(resolveAgentDir()));
			expect(registry.projects).toEqual({});
		} finally {
			_resetBaseDir();
			restoreEnv();
		}
	});

	test("tui dismissed prompt defaults to project for the session without persisting", async () => {
		const home = setupTempHome();
		const project = makeProjectDir();
		try {
			// selectImpl returning undefined simulates the user dismissing the popup.
			const { ctx, calls } = fakeCtx(project, "tui", async () => undefined);
			await resolveAndApplyScope(ctx);
			expect(calls).toEqual(["select"]);
			// Dismissed = no explicit choice: default to project this session, but
			// do NOT write the registry (the next session prompts again).
			const root = resolveProjectRoot(project);
			expect(dailyPath("2026-01-01")).toBe(
				path.join(home, ".pi", "agent", "memory", "projects", projectDirName(root), "daily", "2026-01-01.md"),
			);
			const registry = readRegistry(registryPath(resolveAgentDir()));
			expect(registry.projects).toEqual({});
		} finally {
			_resetBaseDir();
			restoreEnv();
		}
	});

	test("tui mode still prompts and persists the project choice", async () => {
		setupTempHome();
		const project = makeProjectDir();
		try {
			const { ctx, calls } = fakeCtx(project, "tui", async () => SCOPE_PROMPT_OPTIONS[1]);
			await resolveAndApplyScope(ctx);
			expect(calls).toEqual(["select"]);
			const root = resolveProjectRoot(project);
			const key = normalizeProjectKey(root);
			const registry = readRegistry(registryPath(resolveAgentDir()));
			expect(registry.projects[key]?.mode).toBe("project");
			expect(registry.projects[key]?.dir).toBe(projectDirName(root));
		} finally {
			_resetBaseDir();
			restoreEnv();
		}
	});

	test("tui mode persists an explicit global choice", async () => {
		const home = setupTempHome();
		const project = makeProjectDir();
		try {
			const { ctx, calls } = fakeCtx(project, "tui", async () => SCOPE_PROMPT_OPTIONS[0]);
			await resolveAndApplyScope(ctx);
			expect(calls).toEqual(["select"]);
			const root = resolveProjectRoot(project);
			const key = normalizeProjectKey(root);
			const registry = readRegistry(registryPath(resolveAgentDir()));
			expect(registry.projects[key]?.mode).toBe("global");
			// Global scope writes to the shared global location, not a project dir.
			expect(dailyPath("2026-01-01")).toBe(path.join(home, ".pi", "agent", "memory", "daily", "2026-01-01.md"));
		} finally {
			_resetBaseDir();
			restoreEnv();
		}
	});

	test("registry entry wins in rpc mode without prompting", async () => {
		const home = setupTempHome();
		const project = makeProjectDir();
		try {
			const root = resolveProjectRoot(project);
			const key = normalizeProjectKey(root);
			const registryFile = registryPath(resolveAgentDir());
			writeRegistry(registryFile, setProjectMode({ projects: {} }, key, "project", projectDirName(root)));
			const { ctx, calls } = fakeCtx(project, "rpc");
			await resolveAndApplyScope(ctx);
			expect(calls).toEqual([]);
			// Project scope applied under the per-project directory.
			expect(dailyPath("2026-01-01")).toBe(
				path.join(home, ".pi", "agent", "memory", "projects", projectDirName(root), "daily", "2026-01-01.md"),
			);
		} finally {
			_resetBaseDir();
			restoreEnv();
		}
	});
});
