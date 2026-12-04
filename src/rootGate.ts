// The root test gate (docs/specs/root-only-test-gate.md): the board's server
// merge push runs the full bun test suite as the server's own uid — uid 0 in
// the ottr-worker:local server container — before it fast-forwards and pushes.
// Work and merge turns run as per-project turn uids, so the `[requires uid 0]`
// tests skip in every agent-side gate; this gate is the only automated uid-0
// run of the suite. The push-recovery gates (runMergeGates in worktree.ts)
// already run bun test as the server uid for the automatic rebase retry; this
// module covers the first push.

import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childDatabaseEnv, stripServerChildEnv } from "./childEnv.ts";
import { stripGitAuthEnv, stripProxyCredentials } from "./worktree.ts";

/** Hard cap on one gate child: a hung bun must not hold the settle forever. */
const ROOT_GATE_TIMEOUT_MS = 30 * 60 * 1000;

/** Output cap per child; the tail beyond it is lost and the text says so. */
const ROOT_GATE_OUTPUT_MAX = 200_000;

function cappedGateOutput(text: string): string | undefined {
	const t = text.trim();
	if (t === "") return undefined;
	return t.length > ROOT_GATE_OUTPUT_MAX
		? `${t.slice(0, ROOT_GATE_OUTPUT_MAX)}\n… gate output truncated at 200 KB`
		: t;
}

/** The gate request. Production passes only `base` and `head`; the rest are
 *  test seams so the mechanics tests run a tiny fixture instead of a full
 *  install and suite. */
export interface RootGateRequest {
	/** The card's fork point: the docs-only check diffs `<base>..<head>`. */
	base: string;
	/** The branch tip the push would land; null runs the gate with no docs-only
	 *  skip (fail closed: an unknown head is never classified docs-only). */
	head: string | null;
	/** Test seam: where the child's fresh TMPDIR is created. */
	tmpBase?: string;
	/** Test seam: per-child timeout, default 30 minutes. */
	timeoutMs?: number;
	/** Test seam: run the `bun install --frozen-lockfile` step, default true. */
	install?: boolean;
}

export type RootGateResult =
	| {
			ok: true;
			/** "docs-only" when the merged diff classified docs-only and no child ran. */
			skipped: "docs-only" | null;
			head: string | null;
			durationMs: number;
			/** The fresh temp dir the children used; removed before the result lands. */
			tmpDir: string;
	  }
	| {
			ok: false;
			reason: string;
			/** Capped combined output of the failing child. */
			output?: string;
			head: string | null;
			durationMs: number;
			tmpDir: string;
	  };

/** The child env: the same boundary as the merge gates (runMergeGates) — the
 *  database child env, the server strip list, no board coordinates, no git
 *  auth, no proxy credentials — plus a fresh TMPDIR. The server env carries
 *  push credentials and API keys; the gate's captured output lands in the card
 *  log, so nothing else may ride along. */
function gateEnv(tmpDir: string): Record<string, string | undefined> {
	const env = childDatabaseEnv();
	stripServerChildEnv(env);
	delete env.OTTR_BOARD_URL;
	delete env.OTTR_BOARD_TOKEN;
	delete env.OTTR_PROJECT;
	delete env.OTTR_TASK_ID;
	stripProxyCredentials(env);
	stripGitAuthEnv(env);
	env.TMPDIR = tmpDir;
	return env;
}

/** One bounded child; combined stdout+stderr under the cap. */
async function runChild(
	cwd: string,
	argv: string[],
	env: Record<string, string | undefined>,
	timeoutMs: number,
	input?: string,
): Promise<{ code: number; text: string }> {
	const child = Bun.spawn(argv, {
		cwd,
		env: env as Record<string, string>,
		stdin: input === undefined ? "inherit" : "pipe",
		stdout: "pipe",
		stderr: "pipe",
		timeout: timeoutMs,
	});
	if (input !== undefined) {
		child.stdin?.write(input);
		child.stdin?.end();
	}
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { code, text: `${out}${err}` };
}

/** Whether the merged diff `<base>..<head>` is docs-only: every changed path is
 *  a `.md` file and no path is referenced under `src/` (the same rule the
 *  merge turn's docs-only suite skip uses, computed by the board). Git trouble
 *  or a failing reference search answers false: the gate then runs, never
 *  skips on a guess. */
export async function isDocsOnlyMergedDiff(
	cwd: string,
	base: string,
	head: string,
	env: Record<string, string | undefined>,
): Promise<boolean> {
	const diff = await runChild(
		cwd,
		["git", "diff", "--no-renames", "--name-only", "-z", `${base}..${head}`],
		env,
		ROOT_GATE_TIMEOUT_MS,
	);
	if (diff.code !== 0) return false;
	const paths = diff.text.split("\0").filter((p) => p !== "");
	if (!paths.every((p) => p.endsWith(".md"))) return false;
	if (!existsSync(join(cwd, "src"))) return true;
	// A fixed-string search: paths carry regex metacharacters. Exit 0 = a
	// reference exists; 1 = none; anything else on a present src/ tree = the
	// search itself failed, so the gate runs (fail closed).
	const grep = await runChild(
		cwd,
		["grep", "-r", "-F", "-f", "-", "--", "src"],
		env,
		ROOT_GATE_TIMEOUT_MS,
		paths.join("\n"),
	);
	return grep.code === 1;
}

/** Runs the gate on one worktree: a fresh temp dir as the children's TMPDIR,
 *  then `bun install --frozen-lockfile` and `bun test --timeout 20000`, both as
 *  the server's own uid. A missing binary or a spawn fault records a failed
 *  gate — never a fake pass. The temp dir is removed before the result lands. */
export async function runRootTestGate(
	worktree: string,
	o: RootGateRequest,
): Promise<RootGateResult> {
	const started = Date.now();
	const tmpBase =
		o.tmpBase ??
		join(process.env.OTTR_SERVER_DATA_DIR ?? tmpdir(), "root-gate");
	let tmpDir: string;
	try {
		mkdirSync(tmpBase, { recursive: true });
		tmpDir = mkdtempSync(join(tmpBase, "run-"));
	} catch (err) {
		return {
			ok: false,
			reason: `cannot create the gate temp dir: ${String(err)}`,
			head: o.head,
			durationMs: Date.now() - started,
			tmpDir: "",
		};
	}
	const elapsed = () => Date.now() - started;
	const env = gateEnv(tmpDir);
	try {
		if (o.head !== null && o.base !== "") {
			const docsOnly = await isDocsOnlyMergedDiff(
				worktree,
				o.base,
				o.head,
				env,
			);
			if (docsOnly)
				return {
					ok: true,
					skipped: "docs-only",
					head: o.head,
					durationMs: elapsed(),
					tmpDir,
				};
		}
		if (o.install !== false) {
			const inst = await runChild(
				worktree,
				[process.execPath, "install", "--frozen-lockfile"],
				env,
				o.timeoutMs ?? ROOT_GATE_TIMEOUT_MS,
			);
			if (inst.code !== 0)
				return {
					ok: false,
					reason: `bun install exited ${inst.code}`,
					output: cappedGateOutput(inst.text),
					head: o.head,
					durationMs: elapsed(),
					tmpDir,
				};
		}
		const test = await runChild(
			worktree,
			[process.execPath, "test", "--timeout", "20000"],
			env,
			o.timeoutMs ?? ROOT_GATE_TIMEOUT_MS,
		);
		if (test.code !== 0)
			return {
				ok: false,
				reason: `bun test exited ${test.code}`,
				output: cappedGateOutput(test.text),
				head: o.head,
				durationMs: elapsed(),
				tmpDir,
			};
		return {
			ok: true,
			skipped: null,
			head: o.head,
			durationMs: elapsed(),
			tmpDir,
		};
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
}
