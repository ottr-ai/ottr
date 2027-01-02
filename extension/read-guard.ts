// omp extension for board-side runs (work check, review check, retro; OTTR-1793):
// blocks each call of a tool that the run's `--tools` list does not name, except
// omp's memory tools (OTTR-1807), and refuses the read, grep and glob calls that
// reach a restricted folder and that omp's own tools.restrictedFolders gate lets
// through (delimited read lists, archive and database members behind a link,
// suffix-matched paths, wildcard glob folders). The tool list comes from the
// board's argv, the folders from omp's setting. This guard takes no input from
// the environment: the run cwd is worker-written and omp loads its `.env`. It
// fails closed: omp blocks a call whose `tool_call` handler throws.

import { existsSync } from "node:fs";
import { resolve, sep } from "node:path";

/** A list with more segments than this cannot be split safely, so it is blocked. */
const MAX_SEGMENTS = 24;

/**
 * omp serves these from the running omp (same module instances and settings),
 * but its loader rewrites literal specifiers only.
 */
const OMP_MODULES: Record<string, () => Promise<unknown>> = {
	"tools/approval": () => import("@oh-my-pi/pi-coding-agent/tools/approval"),
	"config/settings": () => import("@oh-my-pi/pi-coding-agent/config/settings"),
	"tools/path-utils": () =>
		import("@oh-my-pi/pi-coding-agent/tools/path-utils"),
	"tools/approval-cache": () =>
		import("@oh-my-pi/pi-coding-agent/tools/approval-cache"),
	"tools/fetch": () => import("@oh-my-pi/pi-coding-agent/tools/fetch"),
	"internal-urls/router": () =>
		import("@oh-my-pi/pi-coding-agent/internal-urls/router"),
	"tools/details/glob": () =>
		import("@oh-my-pi/pi-coding-agent/tools/details/glob"),
};

/** The slice of the running omp that the guard uses. */
export interface Host {
	restrictedFolders(cwd: string): readonly string[] | undefined;
	approvalCacheKeyForPath(target: string): string;
	expandPath(path: string): string;
	normalizePathLikeInput(input: string): string;
	resolveReadPath(path: string, cwd: string): Promise<string>;
	findUniqueWorkspaceSuffix(
		path: string,
		cwd: string,
	): Promise<{ absolutePath: string } | null>;
	parseFindPattern(pattern: string): { basePath: string; globPattern: string };
	globSearchPath(args: unknown): string | undefined;
	isRoutedUrl(path: string): boolean;
}

type PathUtils = Pick<
	Host,
	| "expandPath"
	| "normalizePathLikeInput"
	| "resolveReadPath"
	| "findUniqueWorkspaceSuffix"
	| "parseFindPattern"
>;

interface Approval {
	approvalRestrictions(
		settings: unknown,
		cwd: string,
	): { restrictedFolders?: readonly string[] } | undefined;
}

/** `load` imports one omp module by its path below the package (`tools/approval`). */
export async function loadHost(
	load: (module: string) => Promise<unknown>,
): Promise<Host> {
	const [approval, config, paths, cache, fetch, urls, glob] =
		(await Promise.all(Object.keys(OMP_MODULES).map(load))) as [
			Approval,
			{ settings: unknown },
			PathUtils,
			Pick<Host, "approvalCacheKeyForPath">,
			{ parseReadUrlTarget(path: string): unknown },
			{
				InternalUrlRouter: {
					instance(): { canResolve(path: string): boolean };
				};
			},
			Pick<Host, "globSearchPath">,
		];
	return {
		restrictedFolders: (cwd) =>
			approval.approvalRestrictions(config.settings, cwd)?.restrictedFolders,
		approvalCacheKeyForPath: cache.approvalCacheKeyForPath,
		expandPath: paths.expandPath,
		normalizePathLikeInput: paths.normalizePathLikeInput,
		resolveReadPath: paths.resolveReadPath,
		findUniqueWorkspaceSuffix: paths.findUniqueWorkspaceSuffix,
		parseFindPattern: paths.parseFindPattern,
		globSearchPath: glob.globSearchPath,
		isRoutedUrl: (path) =>
			fetch.parseReadUrlTarget(path) !== null ||
			urls.InternalUrlRouter.instance().canResolve(path),
	};
}

/**
 * Every contiguous run of list segments, delimiters kept. omp splits lists at
 * `;`, `,` and whitespace, also in nested steps, so each part that it reads is
 * one of these runs and the guard does not mirror omp's split logic.
 */
function listRuns(text: string): Set<string> {
	// Even indexes are segments, odd indexes are delimiters.
	const pieces = text.split(/([;,\s]+)/);
	if (pieces.length > MAX_SEGMENTS * 2 - 1)
		throw new Error(`Read guard: more than ${MAX_SEGMENTS} path list segments`);
	const runs = new Set<string>();
	for (let from = 0; from < pieces.length; from += 2)
		for (let to = from; to < pieces.length; to += 2)
			runs.add(pieces.slice(from, to + 1).join(""));
	return runs;
}

function rawPaths(
	host: Host,
	toolName: "read" | "grep" | "glob",
	input: unknown,
): string[] {
	const args = input as { path?: unknown; paths?: unknown } | undefined;
	const value =
		toolName === "glob"
			? host.globSearchPath(input)
			: (args?.path ?? args?.paths);
	return [value].flat().filter((path) => typeof path === "string");
}

/** The refusal reason for one read, grep or glob call, or undefined when it may run. */
export async function refusal(
	host: Host,
	toolName: "read" | "grep" | "glob",
	input: unknown,
	cwd: string,
): Promise<string | undefined> {
	const closed = (host.restrictedFolders(cwd) ?? [])
		.filter((label) => label.trim())
		.map((label) => ({
			label,
			key: host.approvalCacheKeyForPath(
				resolve(cwd, host.expandPath(label.trim())),
			),
		}));
	if (closed.length === 0)
		return "Read guard: no restricted folders are configured";

	const holder = (target: string) => {
		const key = host.approvalCacheKeyForPath(target);
		return closed.find((f) => key === f.key || key.startsWith(f.key + sep));
	};

	for (const raw of rawPaths(host, toolName, input)) {
		for (const run of listRuns(host.normalizePathLikeInput(raw))) {
			const part = host.normalizePathLikeInput(run);
			if (!part || (!part.startsWith("file://") && host.isRoutedUrl(part)))
				continue;
			// omp can open the file that ends at any `:` or `?` (selector, archive
			// member, database table, query).
			const names = [
				part,
				...Array.from(part.matchAll(/[:?]/g), (m) => part.slice(0, m.index)),
			].filter(Boolean);
			for (const name of names) {
				const target = await host.resolveReadPath(name, cwd);
				let held = holder(target);
				if (!held && !existsSync(target)) {
					const found = await host.findUniqueWorkspaceSuffix(name, cwd);
					if (found) held = holder(found.absolutePath);
				}
				if (held) return `Restricted folder: ${held.label}`;
			}
			if (toolName !== "glob") continue;
			// omp's gate refuses a `**` or grep tree, not one wildcard folder level.
			const { basePath, globPattern } = host.parseFindPattern(part);
			const base = host.approvalCacheKeyForPath(
				await host.resolveReadPath(basePath, cwd),
			);
			const prefix = base.endsWith(sep) ? base : base + sep;
			const segments = globPattern.split("/");
			for (const { label, key } of closed) {
				if (!key.startsWith(prefix)) continue;
				const below = key.slice(prefix.length).split(sep);
				if (
					globPattern.includes("**") ||
					(segments.length > below.length &&
						(globPattern.includes("{") ||
							below.every((name, i) => new Bun.Glob(segments[i]!).match(name))))
				)
					return `Search reaches restricted folder: ${label}`;
			}
		}
	}
	return undefined;
}

/** omp's memory tools run besides the tool list: a retro stores and reads its lessons with
 * them. A check run has its memory off (check.yml), so omp gives it none. */
const MEMORY_TOOLS = ["recall", "retain", "reflect"];

export default function (pi: {
	on(
		event: "tool_call",
		handler: (
			event: { toolName: string; input?: unknown },
			ctx: { cwd: string },
		) => Promise<{ block: true; reason: string } | undefined>,
	): void;
}): void {
	// A failed load stays rejected, so every later call is blocked too.
	let host: Promise<Host> | undefined;
	// omp offers extension tools and `report_issue` besides `--tools`. Without a
	// list, every call is blocked.
	const at = process.argv.indexOf("--tools");
	const listed = new Set(
		at < 0
			? []
			: [...MEMORY_TOOLS, ...(process.argv[at + 1]?.split(",") ?? [])],
	);
	pi.on("tool_call", async ({ toolName, input }, { cwd }) => {
		if (!listed.has(toolName))
			return {
				block: true,
				reason: `Read guard: ${toolName} is not a tool of this run`,
			};
		if (toolName !== "read" && toolName !== "grep" && toolName !== "glob")
			return undefined;
		host ??= loadHost((m) => OMP_MODULES[m]!());
		const reason = await refusal(await host, toolName, input, cwd);
		return reason ? { block: true, reason } : undefined;
	});
}
