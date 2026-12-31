// OTTR-1511 regression: bun counts a skipped suite (describe.skipIf with a
// true condition) as one skipped test in its printed summary, but the
// inspector's TestReporter stream never reports a suite-level skip. Stryker's
// dry-run data-completeness check compares the two counts and failed every
// full-suite config's dry run while a suite-level skip existed. This test
// collects both counts the way @hughescr/stryker-bun-runner does — spawn
// `bun test --inspect=127.0.0.1:0`, enable TestReporter over the inspector
// WebSocket, collect the events, parse bun's summary — and asserts they agree:
//
// - the real proof suite (scripts/stryker-incremental.proof.test.ts), which
//   carried the last suite-level skip and failed the dry run before the fix;
// - a fixture suite registered through describeWhen(false): nothing registers,
//   so both counts agree at zero;
// - a fixture suite registered through describeWhen(true): it registers and
//   runs, exactly like the describe.skipIf(false) call it replaces.

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const REPO_ROOT = join(import.meta.dir, "..");
const PROOF_FILE = "scripts/stryker-incremental.proof.test.ts";
const LISTENING_LINE = /Listening:[^\n]*\n\s*(ws:\/\/\S+)/;
const RAN_LINE = /^\s*Ran\s+(\d+)\s+tests?\b/;
const PASS_LINE = /^\s*\d+\s+pass\s*$/;
const COUNT_LINE = /^\s*(\d+)\s+(pass|skip|todo|fail|errors?)\s*$/;
const LAST_TEST = "keep-alive";

type EndEvent = { id?: unknown; status?: unknown };

function readBunSummary(output: string): Record<string, number | undefined> {
	const lines = output.split("\n");
	const lastIndex = lines.length - 1;
	const lastMatch = (from: number, re: RegExp) => {
		for (let i = from; i >= 0; i--) {
			const m = re.exec(lines[i]!);
			if (m) return { index: i, match: m };
		}
		return undefined;
	};
	const ran = lastMatch(lastIndex, RAN_LINE);
	const pass = ran
		? lastMatch(ran.index - 1, PASS_LINE)
		: lastMatch(lastIndex, PASS_LINE);
	const summary: Record<string, number | undefined> = {
		pass: 0,
		skip: 0,
		todo: 0,
		fail: 0,
	};
	if (ran) summary.ran = Number.parseInt(ran.match[1]!, 10);
	if (pass) {
		for (const line of lines.slice(pass.index, ran?.index ?? lines.length)) {
			const m = COUNT_LINE.exec(line);
			if (m) summary[m[2]!] = Number.parseInt(m[1]!, 10);
		}
	}
	return summary;
}

/** The child and the harness wait for each other through two empty files: a busy machine
 *  otherwise runs the first test before the reporter is on, or ends the process before the
 *  last event is delivered, and the count is one too low. */
const flagsOf = (dir: string) => ({
	reporterOn: join(dir, "reporter-on"),
	lastTestReported: join(dir, "last-test-reported"),
});

/** Source line for the child: waits for the file, at most 10 s. */
const waitFor = (flag: string): string =>
	`for (let i = 0; i < 1000 && !existsSync(${JSON.stringify(flag)}); i++) await Bun.sleep(10);`;

function writeGate(dir: string): string {
	const file = join(dir, "gate.ts");
	writeFileSync(
		file,
		`import { existsSync } from "node:fs";\n${waitFor(flagsOf(dir).reporterOn)}\n`,
	);
	return file;
}

function writeKeepaliveFixture(dir: string): string {
	const file = join(dir, "zz-keepalive.test.ts");
	writeFileSync(
		file,
		[
			'import { afterAll, expect, test } from "bun:test";',
			'import { existsSync } from "node:fs";',
			`test("${LAST_TEST}", () => {`,
			"\texpect(1).toBe(1);",
			"});",
			"afterAll(async () => {",
			`\t${waitFor(flagsOf(dir).lastTestReported)}`,
			"});",
			"",
		].join("\n"),
	);
	return file;
}

/** Runs `bun test` over the given files with the runner's inspector plumbing
 *  and returns bun's summary skip count plus the inspector's reported skip
 *  count. cwd is the repo root, so the child runs under the repo's real test
 *  preloads (tempHygiene, boardRepoGuard, suiteEnv). */
async function collectCounts(
	testFiles: string[],
	body: string,
): Promise<{
	summarySkip: number;
	inspectorSkip: number;
	summaryPass: number;
	inspectorPass: number;
}> {
	const dir = dirname(testFiles.at(-1)!);
	const args = [
		"test",
		"--inspect=127.0.0.1:0",
		"--max-concurrency=1",
		"--preload",
		writeGate(dir),
		...testFiles,
	];
	const proc = Bun.spawn(["bun", ...args], {
		cwd: REPO_ROOT,
		stdout: "pipe",
		stderr: "pipe",
	});
	const events: { method?: unknown; params?: Record<string, unknown> }[] = [];
	const stderrChunks: string[] = [];
	let lastId: unknown;
	let connected = false;
	let wsClosed = false;
	const decoder = new TextDecoder();
	const stderrDone = (async () => {
		for await (const chunk of proc.stderr) {
			const text = decoder.decode(chunk, { stream: true });
			stderrChunks.push(text);
			const match = LISTENING_LINE.exec(stderrChunks.join(""));
			if (match && !connected) {
				connected = true;
				const ws = new WebSocket(match[1]!);
				ws.onopen = () => {
					ws.send(
						JSON.stringify({
							jsonrpc: "2.0",
							id: 1,
							method: "TestReporter.enable",
							params: {},
						}),
					);
				};
				ws.onmessage = (msg) => {
					const raw =
						typeof msg.data === "string"
							? msg.data
							: new TextDecoder().decode(msg.data);
					for (const frame of raw.split("\n")) {
						if (!frame.trim()) continue;
						try {
							const event = JSON.parse(frame);
							events.push(event);
							const { id, name } = event.params ?? {};
							if (event.id === 1) writeFileSync(flagsOf(dir).reporterOn, "");
							if (name === LAST_TEST) lastId = id;
							if (event.method === "TestReporter.end" && id === lastId)
								writeFileSync(flagsOf(dir).lastTestReported, "");
						} catch {
							// Non-JSON frames carry no test events.
						}
					}
				};
				ws.onclose = () => {
					wsClosed = true;
				};
				ws.onerror = () => {};
			}
		}
	})();
	const stdoutText = await new Response(proc.stdout).text();
	const code = await proc.exited;
	await stderrDone;
	for (let i = 0; i < 50 && !wsClosed; i++) await Bun.sleep(100);
	if (code !== 0)
		throw new Error(
			`${body}: child exited ${code}\n${stderrChunks.join("").slice(-2000)}`,
		);

	const summary = readBunSummary(`${stdoutText}\n${stderrChunks.join("")}`);
	const ends = events
		.filter((e) => e.method === "TestReporter.end")
		.map((e) => (e.params ?? {}) as EndEvent);
	const inspectorSkip = ends.filter((t) => t.status === "skip").length;
	const inspectorPass = ends.filter((t) => t.status === "pass").length;
	return {
		summarySkip: summary.skip ?? -1,
		inspectorSkip,
		summaryPass: summary.pass ?? -1,
		inspectorPass,
	};
}

function scratchDir(): string {
	return mkdtempSync(join(tmpdir(), "ottr-suite-skip-visibility-"));
}

test("the proof suite keeps bun's summary and the inspector in agreement", async () => {
	const dir = scratchDir();
	try {
		const keepalive = writeKeepaliveFixture(dir);
		const counts = await collectCounts(
			[join(REPO_ROOT, PROOF_FILE), keepalive],
			"proof suite",
		);
		expect(
			counts.summarySkip,
			`bun's summary counts ${counts.summarySkip} skipped test(s), the inspector reported ${counts.inspectorSkip}: a suite-level skip is counted by the summary but never reported by the inspector (OTTR-1511)`,
		).toBe(counts.inspectorSkip);
		expect(
			counts.summarySkip,
			"the gated proof suite must register nothing while the proof is disabled",
		).toBe(0);
		expect(counts.inspectorSkip, "the inspector must agree at zero").toBe(0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 15_000);

test("a suite gated by describeWhen(false) registers nothing and both counts agree at zero", async () => {
	const dir = scratchDir();
	try {
		const helperUrl = pathToFileURL(
			join(REPO_ROOT, "src", "test", "describeWhen.ts"),
		).href;
		const file = join(dir, "gated-off.test.ts");
		writeFileSync(
			file,
			[
				`import { describeWhen } from "${helperUrl}";`,
				"",
				'describeWhen(false)("gated suite", () => {',
				"\tafterAll(() => {});",
				'\tfor (const c of ["a", "b"]) {',
				// biome-ignore lint/suspicious/noTemplateCurlyInString: the fixture text must hold a literal `${c}` for the scanner under test
				"\t\ttest(`case ${c}`, () => {});",
				"\t}",
				"});",
				"",
			].join("\n"),
		);
		const keepalive = writeKeepaliveFixture(dir);
		const counts = await collectCounts(
			[file, keepalive],
			"describeWhen(false) suite",
		);
		expect(counts.summarySkip, "summary skip").toBe(0);
		expect(counts.inspectorSkip, "inspector skip").toBe(0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 15_000);

test("a suite gated by describeWhen(true) registers and runs", async () => {
	const dir = scratchDir();
	try {
		const helperUrl = pathToFileURL(
			join(REPO_ROOT, "src", "test", "describeWhen.ts"),
		).href;
		const file = join(dir, "gated-on.test.ts");
		writeFileSync(
			file,
			[
				'import { expect, test } from "bun:test";',
				`import { describeWhen } from "${helperUrl}";`,
				"",
				'describeWhen(true)("gated suite", () => {',
				'\ttest("runs", () => {',
				"\t\texpect(1).toBe(1);",
				"\t});",
				"});",
				"",
			].join("\n"),
		);
		const keepalive = writeKeepaliveFixture(dir);
		const counts = await collectCounts(
			[file, keepalive],
			"describeWhen(true) suite",
		);
		expect(counts.summaryPass, "summary pass").toBeGreaterThanOrEqual(2);
		expect(counts.inspectorPass, "inspector pass").toBeGreaterThanOrEqual(2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 15_000);

// Sanity: the reconciliation harness itself must see the keepalive child's
// passing test, so an accidental inspector-connect failure cannot fake an
// agreement between two zero counts in the proof-suite test above.
test("the harness observes events from a plain passing suite", async () => {
	const dir = scratchDir();
	try {
		const file = join(dir, "plain.test.ts");
		writeFileSync(
			file,
			[
				'import { expect, test } from "bun:test";',
				'test("plain", () => {',
				"\texpect(1).toBe(1);",
				"});",
				"",
			].join("\n"),
		);
		const keepalive = writeKeepaliveFixture(dir);
		const counts = await collectCounts([file, keepalive], "plain suite");
		expect(counts.inspectorPass, "inspector pass").toBeGreaterThanOrEqual(2);
		expect(counts.summarySkip, "summary skip").toBe(0);
		expect(counts.inspectorSkip, "inspector skip").toBe(0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 15_000);
