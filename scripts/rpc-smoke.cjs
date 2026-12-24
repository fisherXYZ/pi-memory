#!/usr/bin/env node
/**
 * RPC-mode smoke test for the per-project memory scope prompt.
 *
 * Spawns `pi --mode rpc` (the mode pi-webview uses) in a fresh project dir with
 * an isolated agent dir, a stub `qmd` that fails (so no real qmd config is
 * touched), and this repo's index.ts loaded via -e.
 *
 * Reports:
 *  - every extension_ui_request method pi emits (the bug: a "select" request
 *    that pi-webview cannot answer during startup)
 *  - whether a get_state command gets a response (the bug: session_start
 *    blocks forever, so the RPC never answers)
 *
 * Usage: node scripts/rpc-smoke.cjs [extra args...]
 */
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const REPO = path.resolve(__dirname, "..");
const EXT = path.join(REPO, "index.ts");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-mem-rpc-smoke-"));
const home = path.join(root, "home");
const agentDir = path.join(root, "agent");
const proj = path.join(root, "proj");
const bin = path.join(root, "bin");
for (const d of [home, agentDir, proj, bin]) fs.mkdirSync(d, { recursive: true });
fs.mkdirSync(path.join(proj, ".git"));
// Stub qmd: on Windows the extension resolves qmd via
// <PATH entry>/node_modules/@tobilu/qmd/dist/cli/qmd.js and runs it with node
// (the .cmd shims are bypassed). Prepend a dir containing a stub qmd.js at
// that relative location so the stub wins the PATH scan; it logs the call and
// exits non-zero => detectQmd() fails => the extension skips all qmd ops.
const qmdStubDir = path.join(root, "qmdstub");
const qmdStubJs = path.join(qmdStubDir, "node_modules", "@tobilu", "qmd", "dist", "cli", "qmd.js");
fs.mkdirSync(path.dirname(qmdStubJs), { recursive: true });
// Force CommonJS so the stub's require() works regardless of parent package.json.
fs.writeFileSync(path.join(qmdStubDir, "package.json"), JSON.stringify({ type: "commonjs" }));
fs.writeFileSync(
	qmdStubJs,
	`const fs = require("fs");
fs.appendFileSync(process.env.PI_MEM_QMD_LOG || "", "called: " + process.argv.slice(2).join(" ") + "\\n");
process.exit(1);
`,
);

// Probe extension: proves -e loading works and shows the ctx the extension sees.
const probePath = path.join(root, "probe-ext.ts");
fs.writeFileSync(
	probePath,
	`import * as fs from "node:fs";
export default function (pi: any) {
	pi.on("session_start", async (_event: any, ctx: any) => {
		try {
			fs.appendFileSync(process.env.PI_MEM_PROBE_LOG || "", \`session_start mode=\${ctx.mode} hasUI=\${ctx.hasUI}\\n\`);
		} catch {}
	});
}
`,
);

// Normalize the PATH env key (Windows env keys are case-insensitive; avoid
// duplicate Path/PATH entries so the stub dir reliably wins).
const env = { ...process.env };
const existingPathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") || "PATH";
const existingPath = env[existingPathKey] || "";
delete env[existingPathKey];
env.PATH = qmdStubDir + path.delimiter + bin + path.delimiter + existingPath;
env.HOME = home;
env.PI_CODING_AGENT_DIR = agentDir;
env.PI_MEM_PROBE_LOG = path.join(root, "probe.log");
env.PI_MEM_QMD_LOG = path.join(root, "qmd-calls.log");
delete env.PI_MEMORY_SCOPE;
delete env.PI_MEMORY_DIR;

const child = spawn(`pi.cmd --mode rpc -e "${probePath.split(path.sep).join("/")}" -e "${EXT.split(path.sep).join("/")}"`, {
	cwd: proj,
	env,
	shell: true, // Windows: .cmd shims require a shell
	windowsHide: true,
});

const events = [];
const uiRequests = [];
const rawLines = [];
let stateResponse = null;
let stderrTail = "";

child.stdout.on("data", (chunk) => {
	for (const line of chunk.toString().split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let obj;
		try {
			obj = JSON.parse(trimmed);
		} catch {
			continue; // not JSON (shouldn't happen on stdout)
		}
		if (rawLines.length < 200) rawLines.push(trimmed.slice(0, 300));
		events.push(obj.type);
		if (obj.type === "extension_error") uiRequests.push(`extension_error:${String(obj.error?.message ?? obj.error).slice(0, 200)}`);
		if (obj.type === "extension_ui_request") {
			uiRequests.push(obj.method);
		}
		if (obj.type === "response" && obj.command === "get_state" && obj.id === "smoke-1") {
			stateResponse = obj;
		}
	}
});
child.stderr.on("data", (chunk) => {
	stderrTail = (stderrTail + chunk.toString()).slice(-20000);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
	await sleep(8000); // let session_start run
	child.stdin.write(JSON.stringify({ type: "get_state", id: "smoke-1" }) + "\n");
	await sleep(4000); // wait for the response
	child.kill();
	await sleep(500);

	let qmdCalls = "(stub never called)";
	try {
		qmdCalls = fs.readFileSync(path.join(root, "qmd-calls.log"), "utf-8").trim() || "(stub called, empty log)";
	} catch {}
	let probe = "(probe never fired)";
	try {
		probe = fs.readFileSync(path.join(root, "probe.log"), "utf-8").trim();
	} catch {}
	// Registry check: in RPC mode the headless project default should now be
	// persisted (scope-switch option A). Find registry.json anywhere under root.
	let registryInfo = "(registry.json not found)";
	try {
		const found = [];
		const walk = (dir) => {
			for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
				const p = path.join(dir, name.name);
				if (name.isDirectory()) walk(p);
				else if (name.name === "registry.json") found.push(p);
			}
		};
		walk(root);
		if (found.length) {
			registryInfo = found
				.map((p) => `${path.relative(root, p)}: ${fs.readFileSync(p, "utf-8").replace(/\s+/g, " ").trim()}`)
				.join(" | ");
		}
	} catch (e) {
		registryInfo = `(registry check error: ${e?.message ?? e})`;
	}
	try {
		fs.rmSync(root, { recursive: true, force: true });
	} catch {}

	const types = [...new Set(events)];
	console.log("event types      :", types.join(", ") || "(none)");
	console.log("ui request methods:", uiRequests.length ? uiRequests.join(", ") : "(none)");
	console.log("select requested :", uiRequests.includes("select") ? "YES (BUG)" : "no");
	console.log("get_state answered:", stateResponse ? `YES (success=${stateResponse.success})` : "NO (blocked)");
	console.log("stub qmd         :", qmdCalls);
	console.log("probe extension  :", probe);
	console.log("registry (rpc)   :", registryInfo);
	console.log("--- raw stdout (first lines) ---");
	for (const l of rawLines) console.log("  " + l);
	if (stderrTail) {
		console.log("--- stderr tail ---");
		console.log(stderrTail);
	}
	const bugPresent = uiRequests.includes("select") || !stateResponse;
	console.log(bugPresent ? "RESULT: BUG PRESENT" : "RESULT: CLEAN");
	process.exit(0);
})();
