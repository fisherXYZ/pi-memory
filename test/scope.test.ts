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
