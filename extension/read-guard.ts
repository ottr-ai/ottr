// omp extension: refuses board-side reads and searches that reach a restricted
// folder (OTTR-1793). Board-side runs (work check, review check, retro) have no
// interactive approval prompt, so omp's tools.restrictedFolders gate is the only
// refuser, and it misses two shapes, both reproduced against omp 19.8.14: a
// `read` whose path is a delimited list (`README.md;closed/x.ts` passes the gate
// and returns the closed file's content) and a grep/glob whose search tree
// reaches a closed folder without a `**`-recursive root (`glob pattern
// ../*/*.ts` lists the closed folder's entries). This handler refuses both.
// Loaded per run via `--extension`; a throwing handler is fail-closed — omp's
// runner turns the throw into `{ block: true }`.

import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";

const FOLDERS_ENV = "OTTR_CHECK_GUARD_FOLDERS";
const OMP_SRC_ENV = "OTTR_CHECK_GUARD_OMP_SRC";

/** The refusal a guarded call gets. */
interface Block {
	block: true;
	reason: string;
}

/** The closed folders one guard pass checks against. */
interface ClosedFolders {
	/** Paths as configured: the label a refusal names. */
	folders: string[];
	/** Their resolved cache keys, parallel to `folders`. */
	keys: string[];
}

/**
 * The closed folders from `OTTR_CHECK_GUARD_FOLDERS`, or null when the env is
 * absent (interactive runs never set it, so the guard stays inert). Blank
 * entries drop, mirroring omp's own restricted-folder config. A present-but-
 * unparsable value throws, which the caller turns into a fail-closed block.
 */
export function parseFoldersEnv(value: string | undefined): string[] | null {
	if (value === undefined) return null;
	const parsed: unknown = JSON.parse(value);
	if (!Array.isArray(parsed))
		throw new Error(
			`${FOLDERS_ENV} must be a JSON array of absolute folder paths`,
		);
	return parsed.filter(
		(entry): entry is string =>
			typeof entry === "string" && entry.trim().length > 0,
	);
}

// omp's modules load lazily inside the handler and cache after the first
// success: a load failure at module top level would only log a startup notice
// and the run would continue unguarded, while a handler-time throw blocks.
// Static imports cannot work here: the specifier is runtime-selected (the env
// path, or the installed binary's realpath) and @oh-my-pi is not installed
// beside this extension. The interfaces mirror the omp slice this guard reads.
interface SearchApprovableTool {
	approvalCacheTargets(args: unknown): readonly string[] | undefined;
}
interface OmpModules {
	approval: {
		restrictedFolderReason(
			tool: unknown,
			args: unknown,
			restrictions: unknown,
		): string | undefined;
	};
	approvalCache: { approvalCacheKeyForPath(target: string): string };
	approvalTargets: {
		approvalTreeSearchFolderKey(key: string): string | undefined;
	};
	read: {
		ReadTool: new (session: never) => SearchApprovableTool;
		splitImageQuestionTarget(readPath: string): { path: string };
	};
	grep: { GrepTool: new (session: never) => SearchApprovableTool };
	glob: { GlobTool: new (session: never) => SearchApprovableTool };
	pathUtils: {
		expandPath(filePath: string): string;
		normalizePathLikeInput(input: string): string;
		splitDelimitedPathEntry(
			entry: string,
			cwd: string,
		): Promise<string[] | null>;
		splitMixedUrlPathList(
			entry: string,
			cwd: string,
			isUrl: (part: string) => boolean,
		): Promise<string[] | null>;
	};
	fetch: { parseReadUrlTarget(readPath: string): unknown };
	router: {
		InternalUrlRouter: { instance(): { canResolve(input: string): boolean } };
	};
	settings: {
		Settings: { isolated(overrides?: Record<string, unknown>): unknown };
	};
}

async function loadOmp(): Promise<OmpModules> {
	const src = resolveOmpSrc();
	const [
		approval,
		approvalCache,
		approvalTargets,
		read,
		grep,
		glob,
		pathUtils,
		fetch,
		router,
		settings,
	] = await Promise.all([
		import(`${src}/tools/approval.ts`),
		import(`${src}/tools/approval-cache.ts`),
		import(`${src}/tools/approval-targets.ts`),
		import(`${src}/tools/read.ts`),
		import(`${src}/tools/grep.ts`),
		import(`${src}/tools/glob.ts`),
		import(`${src}/tools/path-utils.ts`),
		import(`${src}/tools/fetch.ts`),
		import(`${src}/internal-urls/router.ts`),
		import(`${src}/config/settings.ts`),
	]);
	return {
		approval,
		approvalCache,
		approvalTargets,
		read,
		grep,
		glob,
		pathUtils,
		fetch,
		router,
		settings,
	};
}

let ompPromise: Promise<OmpModules> | undefined;

function omp(): Promise<OmpModules> {
	ompPromise ??= loadOmp().catch((error: unknown) => {
		// Forget the failure so a later call retries; every call still throws.
		ompPromise = undefined;
		throw error;
	});
	return ompPromise;
}

/** omp's source dir: the configured one, or the installed binary's (`<root>/dist/cli.js` → `<root>/src`). */
function resolveOmpSrc(): string {
	const configured = process.env[OMP_SRC_ENV];
	if (configured !== undefined && configured.trim().length > 0)
		return realpathSync(configured);
	const bin = Bun.which("omp");
	if (bin === null)
		throw new Error(
			`cannot resolve omp source: ${OMP_SRC_ENV} unset and omp is not on PATH`,
		);
	let dir = dirname(realpathSync(bin));
	if (basename(dir) === "dist") dir = dirname(dir);
	return resolve(dir, "src");
}

interface GuardTools {
	read: SearchApprovableTool;
	grep: SearchApprovableTool;
	glob: SearchApprovableTool;
}

const toolsByCwd = new Map<string, GuardTools>();

/** One tool set per cwd string: the approval-targets code reads only `session.cwd` (and `settings`). */
function toolsFor(mods: OmpModules, cwd: string): GuardTools {
	const cached = toolsByCwd.get(cwd);
	if (cached !== undefined) return cached;
	const session = {
		cwd,
		settings: mods.settings.Settings.isolated({}),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
	} as never;
	const tools = {
		read: new mods.read.ReadTool(session),
		grep: new mods.grep.GrepTool(session),
		glob: new mods.glob.GlobTool(session),
	};
	toolsByCwd.set(cwd, tools);
	return tools;
}

/** Whether `candidate` is `root` itself or inside it; both sides are resolved cache keys. */
function within(root: string, candidate: string): boolean {
	return candidate === root || candidate.startsWith(`${root}/`);
}

interface GuardPass {
	mods: OmpModules;
	tools: GuardTools;
	folders: ClosedFolders;
	cwd: string;
}

/** omp's restricted-folder refusal for one read target, or undefined when it allows. */
function refusalFor(pass: GuardPass, target: string): Block | undefined {
	const reason = pass.mods.approval.restrictedFolderReason(
		pass.tools.read,
		{ path: target },
		{ restrictedFolders: pass.folders.folders, cwd: pass.cwd },
	);
	return reason === undefined ? undefined : { block: true, reason };
}

/**
 * Prefixes a special-source read opens even though the whole path string names
 * no file: the text before a selector-like `:` (sqlite `link.db:tasks`, an
 * archive member) or a `?` query. ReadTool peels these at execution, but omp's
 * approval targets keep the whole string when the tail is not a line selector,
 * so a committed link to a closed database read as `link.db:tasks` slips by.
 */
function peeledPrefixes(part: string): string[] {
	const prefixes: string[] = [];
	for (const separator of [":", "?"]) {
		const last = part.lastIndexOf(separator);
		if (last > 0) prefixes.push(part.slice(0, last));
		const first = part.indexOf(separator);
		if (first > 0 && first !== last) prefixes.push(part.slice(0, first));
	}
	// A prefix that still holds delimiters is a list fragment, not one literal path.
	return prefixes.filter(
		(prefix) => prefix.length > 0 && !/[;,\s]/.test(prefix),
	);
}

function guardReadPart(pass: GuardPass, part: string): Block | undefined {
	const { mods, folders, cwd } = pass;
	// A routed target (web page, MCP resource) touches no folder. A `file://`
	// part is the exception: ReadTool expands it to a filesystem path and reads
	// the file, so the expanded target is FS-checked like any read.
	const questionFree = mods.read.splitImageQuestionTarget(part).path;
	if (questionFree.startsWith("file://")) {
		return refusalFor(pass, mods.pathUtils.expandPath(questionFree));
	}
	if (
		mods.fetch.parseReadUrlTarget(part) !== null ||
		mods.router.InternalUrlRouter.instance().canResolve(part)
	) {
		return undefined;
	}
	// omp's own refusal: existing files and folders, symlinks (keys resolve
	// through them), line selectors (`:1-5`, `:raw`) and `?q=` image questions.
	const refused = refusalFor(pass, part);
	if (refused !== undefined) return refused;
	// Special-source selector peeling: only when the whole part names no literal
	// file, so a real `notes:1` file is not mistaken for a selector on `notes`.
	if (existsSync(resolve(cwd, part))) return undefined;
	for (const prefix of peeledPrefixes(part)) {
		const absolute = resolve(cwd, prefix);
		if (!existsSync(absolute)) continue;
		const key = mods.approvalCache.approvalCacheKeyForPath(absolute);
		const hit = folders.keys.findIndex((folderKey) => within(folderKey, key));
		if (hit >= 0)
			return {
				block: true,
				reason: `Restricted folder: ${folders.folders[hit]}`,
			};
	}
	return undefined;
}

/**
 * Mirrors ReadTool.execute's splitting order, so the guard checks what the read
 * opens: URL-mixed `;` lists first, then the ordinary `;`/`,`/whitespace list,
 * else the whole string as one path. A candidate that still holds delimiters
 * and names no file — omp's whitespace split needs every fragment to exist, so
 * a spaced filename inside the list keeps it unsplit — has its fragments
 * checked too: the read errors either way, and refusing a list-shaped path
 * that names a closed part is the safe side.
 */
async function guardRead(
	pass: GuardPass,
	input: unknown,
): Promise<Block | undefined> {
	const { mods, cwd } = pass;
	let readPath = String(
		(input as { path?: unknown } | null | undefined)?.path ?? "",
	);
	if (readPath.trim().length === 0) return undefined;
	if (readPath.startsWith("file://"))
		readPath = mods.pathUtils.expandPath(readPath);
	const normalized = mods.pathUtils.normalizePathLikeInput(readPath);
	const mixed = await mods.pathUtils.splitMixedUrlPathList(
		normalized,
		cwd,
		(part) =>
			mods.fetch.parseReadUrlTarget(part) !== null ||
			mods.router.InternalUrlRouter.instance().canResolve(part),
	);
	const parts = mixed ??
		(await mods.pathUtils.splitDelimitedPathEntry(normalized, cwd)) ?? [
			normalized,
		];
	const candidates: string[] = [];
	for (const part of parts) {
		candidates.push(part);
		// A part that still holds delimiters names no file by itself — omp keeps
		// it whole and errors on the read. Its fragments are checked too, so a
		// closed part inside the unsplit fragment is still refused.
		if (/[;,\s]/.test(part) && !existsSync(resolve(cwd, part))) {
			candidates.push(
				...part.split(/[;,\s]+/).filter((fragment) => fragment.length > 0),
			);
		}
	}
	for (const part of candidates) {
		const refused = guardReadPart(pass, part);
		if (refused !== undefined) return refused;
	}
	return undefined;
}

/**
 * Tree reach for grep/glob, keyed the way omp keys searches. A search root
 * inside a closed folder reads it, and a root above one reaches into it; omp's
 * own rule covers only recursive `**` roots, so a one-level glob rooted at the
 * parent (`../*` over `*.ts`) listed a closed folder's entries.
 */
function guardSearch(
	pass: GuardPass,
	tool: SearchApprovableTool,
	input: unknown,
): Block | undefined {
	const { mods, folders } = pass;
	const targets = tool.approvalCacheTargets(input) ?? [];
	for (const target of targets) {
		const folder =
			mods.approvalTargets.approvalTreeSearchFolderKey(target) ?? target;
		if (!isAbsolute(folder)) continue;
		const key = mods.approvalCache.approvalCacheKeyForPath(folder);
		for (const [index, folderKey] of folders.keys.entries()) {
			if (within(folderKey, key) || within(key, folderKey)) {
				return {
					block: true,
					reason: `Search reaches restricted folder: ${folders.folders[index]}`,
				};
			}
		}
	}
	return undefined;
}

interface ToolCallEvent {
	toolName?: unknown;
	input?: unknown;
}
interface HandlerContext {
	cwd: string;
}

async function handleToolCall(
	event: ToolCallEvent,
	ctx: HandlerContext,
): Promise<Block | undefined> {
	const toolName = typeof event.toolName === "string" ? event.toolName : "";
	if (toolName !== "read" && toolName !== "grep" && toolName !== "glob")
		return undefined;
	// Read per call: the board sets the env only for guard-configured runs, and
	// an empty folder list guards nothing.
	const folders = parseFoldersEnv(process.env[FOLDERS_ENV]);
	if (folders === null || folders.length === 0) return undefined;
	const mods = await omp();
	const pass: GuardPass = {
		mods,
		tools: toolsFor(mods, ctx.cwd),
		folders: {
			folders,
			keys: folders.map((folder) =>
				mods.approvalCache.approvalCacheKeyForPath(folder),
			),
		},
		cwd: ctx.cwd,
	};
	if (toolName === "read") return guardRead(pass, event.input);
	return guardSearch(
		pass,
		toolName === "grep" ? pass.tools.grep : pass.tools.glob,
		event.input,
	);
}

export default function (pi: {
	on(
		event: string,
		handler: (event: ToolCallEvent, ctx: HandlerContext) => unknown,
	): void;
}): void {
	pi.on("tool_call", (event, ctx) => handleToolCall(event, ctx));
}
