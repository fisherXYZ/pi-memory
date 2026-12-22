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
	decideScope,
	normalizeProjectKey,
	parseScopeEnv,
	projectDirName,
	type Registry,
	type RegistryEntry,
	readRegistry,
	registryPath,
	resolveAgentDir,
	resolveProjectRoot,
	setProjectMode,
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
		expect(decideScope({ envScope: "project", entry, hasUI: true })).toEqual({
			mode: "project",
			source: "env",
			persist: false,
		});
	});
	test("registry entry wins over headless fallback", () => {
		expect(decideScope({ entry, hasUI: false })).toEqual({
			mode: "project",
			source: "registry",
			persist: false,
		});
	});
	test("headless unknown project falls back to global without persisting", () => {
		expect(decideScope({ hasUI: false })).toEqual({ mode: "global", source: "headless", persist: false });
	});
	test("ui unknown project prompts", () => {
		const d = decideScope({ hasUI: true });
		expect(d.source).toBe("prompt");
		expect(d.mode).toBeUndefined();
	});
});
