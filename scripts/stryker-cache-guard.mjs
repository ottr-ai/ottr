// Cache guard for Stryker's incremental mode (docs/specs/mutation-cache.md "Cache guard").
// Stryker reuses a cached verdict when the diff of the file does not touch the mutant's own
// range and its tests did not change, so an edit beside a mutant, in an imported module, in
// test-file code outside a test body, or in the dependencies keeps a stale verdict. Before
// Stryker reads the cache, the guard drops every mutated file whose text changed and every
// test file whose import closure changed, and cold-starts on an environment change.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isStrykerRun } from "./stryker-load.mjs";

const SIDECAR_VERSION = 1;
const SCANNED = /\.(?:ts|tsx|js|mjs|cjs|jsx)$/;
const SUFFIXES = [
	".ts",
	".tsx",
	".js",
	".mjs",
	".cjs",
	"/index.ts",
	"/index.js",
];
// `from "x"` (import, import type, export ... from), `import "x"`, `import("x")`, and
// `require("x")`. A match inside a comment or a string only widens the closure, which
// keeps the guard sound.
const SPECIFIER =
	/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(["'])(\.\.?\/[^"'\r\n]*)\1/g;

/** Root files whose bytes go into the environment hash. */
export const ENV_ROOT_FILES = [
	"bun.lock",
	"package.json",
	"bunfig.toml",
	"tsconfig.json",
];
/** The shared Stryker modules in scripts/ whose bytes go into the environment hash. */
export const GUARD_MODULES = [
	"stryker-base.mjs",
	"stryker-load.mjs",
	"stryker-cache-guard.mjs",
];

/**
 * The incremental options of one config. On a Stryker run, the guard prunes the cache
 * first and writes the sidecar again at exit, so test files that the run found first
 * are in it.
 * @param {string} name
 * @param {string | URL} configUrl
 */
export function incrementalCache(name, configUrl) {
	const incrementalFile = `reports/stryker-incremental-${name}.json`;
	if (isStrykerRun()) {
		const root = process.cwd();
		const startedAtMs = Date.now();
		const result = pruneIncrementalCache({
			root,
			incrementalFile,
			configFile: fileURLToPath(configUrl),
		});
		console.log(guardLogLine(incrementalFile, result));
		process.once("exit", () => {
			writeSidecarAfterRun({
				root,
				incrementalFile,
				env: result.env,
				hashes: result.hashes,
				startedAtMs,
			});
		});
	}
	return { incremental: true, incrementalFile };
}

/**
 * @param {string} incrementalFile
 * @param {{ action: string, reason?: string, droppedFiles: string[], droppedTestFiles: string[] }} result
 */
function guardLogLine(incrementalFile, result) {
	const reason = result.reason ? ` (${result.reason})` : "";
	const files = result.droppedFiles.join(", ");
	const tests = result.droppedTestFiles.join(", ");
	return `stryker-cache-guard: ${incrementalFile}: ${result.action}${reason}; dropped mutated files [${files}]; dropped test files [${tests}]`;
}

/** @param {string} incrementalFile */
export function sidecarFile(incrementalFile) {
	return incrementalFile.replace(/\.json$/, ".guard.json");
}

/** @param {string} abs */
function readOrMissing(abs) {
	try {
		return readFileSync(abs);
	} catch {
		return Buffer.from("missing");
	}
}

/** @param {string} abs */
function installedVersion(abs) {
	try {
		return String(JSON.parse(readFileSync(abs, "utf8")).version);
	} catch {
		return "missing";
	}
}

function bunVersion() {
	const run = spawnSync("bun", ["--version"], { encoding: "utf8" });
	if (run.error || run.status !== 0) return "missing";
	return run.stdout.trim();
}

/**
 * sha256 hex over everything that can change a verdict without a source diff: the
 * lockfile, the package and tool configs, the config file, the shared Stryker modules,
 * the installed Stryker and runner versions, and the Bun version. Each input goes into
 * the hash with its label and length, so two inputs cannot trade bytes.
 * @param {string} root
 * @param {string} configFile
 */
export function envFingerprint(root, configFile) {
	/** @type {[string, Buffer][]} */
	const inputs = [];
	for (const name of ENV_ROOT_FILES) {
		inputs.push([`root:${name}`, readOrMissing(resolve(root, name))]);
	}
	inputs.push(["config", readOrMissing(resolve(root, configFile))]);
	for (const name of GUARD_MODULES) {
		const abs = fileURLToPath(new URL(`./${name}`, import.meta.url));
		inputs.push([`guard:${name}`, readOrMissing(abs)]);
	}
	for (const pkg of ["@stryker-mutator/core", "@hughescr/stryker-bun-runner"]) {
		const manifest = resolve(root, "node_modules", pkg, "package.json");
		inputs.push([`version:${pkg}`, Buffer.from(installedVersion(manifest))]);
	}
	inputs.push(["bun --version", Buffer.from(bunVersion())]);
	const hash = createHash("sha256");
	for (const [label, bytes] of inputs) {
		hash.update(`${label}\0${bytes.length}\0`);
		hash.update(bytes);
	}
	return hash.digest("hex");
}

/** @param {string} abs */
function isFile(abs) {
	try {
		return statSync(abs).isFile();
	} catch {
		return false;
	}
}

/**
 * The root-relative POSIX path of abs, or null when abs is outside root or under
 * node_modules.
 * @param {string} root
 * @param {string} abs
 */
function projectPath(root, abs) {
	const rel = relative(root, abs);
	if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) return null;
	if (isAbsolute(rel)) return null;
	const posix = rel.split(sep).join("/");
	return posix.split("/").includes("node_modules") ? null : posix;
}

/**
 * @param {string} fromAbs
 * @param {string} specifier
 */
function resolveSpecifier(fromAbs, specifier) {
	const base = resolve(dirname(fromAbs), specifier);
	if (isFile(base)) return base;
	const suffix = SUFFIXES.find((candidate) => isFile(base + candidate));
	return suffix === undefined ? null : base + suffix;
}

/**
 * relFile plus every project file that it reaches through relative imports,
 * `export ... from`, `import()`, and `require()`, sorted. Only script files are scanned
 * for further imports.
 * @param {string} root
 * @param {string} relFile
 * @param {(abs: string) => string} [read]
 */
export function importClosure(
	root,
	relFile,
	read = (abs) => readFileSync(abs, "utf8"),
) {
	const start = relFile.split("\\").join("/");
	const seen = new Set([start]);
	const queue = [start];
	for (let rel = queue.shift(); rel !== undefined; rel = queue.shift()) {
		const abs = resolve(root, rel);
		if (!SCANNED.test(rel) || !isFile(abs)) continue;
		for (const match of read(abs).matchAll(SPECIFIER)) {
			const target = resolveSpecifier(abs, match[2] ?? "");
			const next = target === null ? null : projectPath(root, target);
			if (next === null || seen.has(next)) continue;
			seen.add(next);
			queue.push(next);
		}
	}
	return [...seen].sort();
}

/**
 * The `./` entries of every `preload = [...]` array in `<root>/bunfig.toml`,
 * root-relative.
 * @param {string} root
 */
export function preloadFiles(root) {
	let text;
	try {
		text = readFileSync(resolve(root, "bunfig.toml"), "utf8");
	} catch {
		return [];
	}
	const code = text
		.split("\n")
		.map((line) => line.replace(/#.*$/, ""))
		.join("\n");
	/** @type {string[]} */
	const files = [];
	for (const array of code.matchAll(/\bpreload\s*=\s*\[([^\]]*)\]/g)) {
		for (const entry of (array[1] ?? "").matchAll(/(["'])(\.\/[^"']*)\1/g)) {
			const rel = projectPath(root, resolve(root, entry[2] ?? ""));
			if (rel !== null && !files.includes(rel)) files.push(rel);
		}
	}
	return files;
}

/**
 * sha256 hex of the current bytes, or null when the file is missing. Memoized in
 * hashes, so the exit hook reuses the hashes of the prune.
 * @param {string} root
 * @param {string} rel
 * @param {Map<string, string | null>} hashes
 */
function fileHash(root, rel, hashes) {
	const known = hashes.get(rel);
	if (known !== undefined) return known;
	let digest = null;
	if (isFile(resolve(root, rel))) {
		const bytes = readFileSync(resolve(root, rel));
		digest = createHash("sha256").update(bytes).digest("hex");
	}
	hashes.set(rel, digest);
	return digest;
}

/** @param {string} root */
function preloadClosureOf(root) {
	const closures = preloadFiles(root).map((file) => importClosure(root, file));
	return [...new Set(closures.flat())];
}

/**
 * @param {string} abs
 * @param {string} text
 */
function writeAtomic(abs, text) {
	const tmp = `${abs}.tmp-${process.pid}`;
	writeFileSync(tmp, text);
	renameSync(tmp, abs);
}

/**
 * Writes the sidecar for the current tree: the hash of each file in the closure of
 * each test file, plus the preload closures. A missing file gets no entry, so it
 * counts as changed on the next run.
 * @param {string} root
 * @param {string} incrementalFile
 * @param {string} env
 * @param {string[]} testFiles
 * @param {Map<string, string | null>} hashes
 */
function writeSidecar(root, incrementalFile, env, testFiles, hashes) {
	const covered = new Set(preloadClosureOf(root));
	for (const testFile of testFiles) {
		if (testFile === "") continue;
		for (const file of importClosure(root, testFile)) covered.add(file);
	}
	/** @type {Record<string, string>} */
	const files = {};
	for (const file of [...covered].sort()) {
		const digest = fileHash(root, file, hashes);
		if (digest !== null) files[file] = digest;
	}
	writeAtomic(
		resolve(root, sidecarFile(incrementalFile)),
		JSON.stringify({ version: SIDECAR_VERSION, env, files }),
	);
}

/**
 * The parsed JSON of a file, or undefined when it cannot be read or parsed.
 * @param {string} abs
 * @returns {any}
 */
function readJson(abs) {
	try {
		return JSON.parse(readFileSync(abs, "utf8"));
	} catch {
		return undefined;
	}
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * True when a file of the closure differs from the sidecar's hash. A file that the
 * sidecar does not list counts as changed.
 * @param {string} root
 * @param {string[]} closure
 * @param {Record<string, unknown>} known
 * @param {Map<string, string | null>} hashes
 */
function closureChanged(root, closure, known, hashes) {
	return closure.some((file) => {
		const recorded = known[file];
		return (
			typeof recorded !== "string" || fileHash(root, file, hashes) !== recorded
		);
	});
}

/**
 * Prunes the incremental report before Stryker reads it, then writes the sidecar for
 * the current tree. See docs/specs/mutation-cache.md "Cache guard" for the rules.
 * @param {{ root: string, incrementalFile: string, configFile: string, env?: string, hashes?: Map<string, string | null> }} options
 */
export function pruneIncrementalCache({
	root,
	incrementalFile,
	configFile,
	env = envFingerprint(root, configFile),
	hashes = new Map(),
}) {
	const cacheAbs = resolve(root, incrementalFile);
	const sidecarAbs = resolve(root, sidecarFile(incrementalFile));
	/** @type {string[]} */
	const droppedFiles = [];
	/** @type {string[]} */
	const droppedTestFiles = [];
	/**
	 * @param {"none" | "cold" | "kept" | "pruned"} action
	 * @param {string} [reason]
	 */
	const outcome = (action, reason) => ({
		action,
		...(reason === undefined ? {} : { reason }),
		droppedFiles,
		droppedTestFiles,
		env,
		hashes,
	});
	/** @param {string} reason */
	const cold = (reason) => {
		rmSync(cacheAbs, { force: true });
		rmSync(sidecarAbs, { force: true });
		return outcome("cold", reason);
	};
	if (!isFile(cacheAbs)) return outcome("none");
	if (!isFile(sidecarAbs)) return cold("no sidecar");
	const sidecar = readJson(sidecarAbs);
	if (
		!isRecord(sidecar) ||
		sidecar.version !== SIDECAR_VERSION ||
		typeof sidecar.env !== "string" ||
		!isRecord(sidecar.files)
	) {
		return cold("unreadable sidecar");
	}
	if (sidecar.env !== env) return cold("environment changed");
	const report = readJson(cacheAbs);
	if (!isRecord(report) || !isRecord(report.files)) {
		return cold("unreadable cache");
	}
	const testFiles = isRecord(report.testFiles) ? report.testFiles : {};
	const testFileKeys = Object.keys(testFiles);

	for (const file of Object.keys(report.files)) {
		const abs = resolve(root, file);
		const current = isFile(abs) ? readFileSync(abs, "utf8") : null;
		if (current === null || current !== report.files[file]?.source) {
			delete report.files[file];
			droppedFiles.push(file);
		}
	}
	const preloadClosure = preloadClosureOf(root);
	for (const testFile of testFileKeys) {
		if (
			testFile === "" ||
			closureChanged(
				root,
				[...importClosure(root, testFile), ...preloadClosure],
				sidecar.files,
				hashes,
			)
		) {
			delete testFiles[testFile];
			droppedTestFiles.push(testFile);
		}
	}
	const pruned = droppedFiles.length > 0 || droppedTestFiles.length > 0;
	if (pruned) writeAtomic(cacheAbs, JSON.stringify(report));
	writeSidecar(root, incrementalFile, env, testFileKeys, hashes);
	return outcome(pruned ? "pruned" : "kept");
}

/**
 * Writes the sidecar again after the run when Stryker wrote the cache during it, so
 * the test files that the run found first are in it. Returns true when it wrote the
 * sidecar.
 * @param {{ root: string, incrementalFile: string, env: string, hashes: Map<string, string | null>, startedAtMs: number }} options
 */
export function writeSidecarAfterRun({
	root,
	incrementalFile,
	env,
	hashes,
	startedAtMs,
}) {
	const cacheAbs = resolve(root, incrementalFile);
	if (!isFile(cacheAbs) || statSync(cacheAbs).mtimeMs < startedAtMs) {
		return false;
	}
	const report = readJson(cacheAbs);
	// An unreadable cache gets no new sidecar: the next run then starts cold.
	if (!isRecord(report)) return false;
	const testFiles = isRecord(report.testFiles)
		? Object.keys(report.testFiles)
		: [];
	writeSidecar(root, incrementalFile, env, testFiles, hashes);
	return true;
}
