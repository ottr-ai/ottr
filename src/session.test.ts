// OTTR-1558: the `kills:` and `mutation reason:` line numbers name lines of d7c30d00 (the delta gate's range head), not of the current source.
// Pure readers of omp's JSONL transcripts, tested directly against temp dirs —
// no store fixture (SQLite, WAL, instance lock) needed.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	truncateSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
// The wall-clock bounds that a Stryker dry run can hit scale on this gate
// (OTTR-1423): per-test coverage instrumentation inflates every measured call.
import { isStrykerTestRun } from "../scripts/stryker-load.mjs";
import {
	cleanTitle,
	firstSessionTitle,
	firstWorkTitle,
	readTranscript,
	type SessionDirCache,
	sessionContext,
	sessionFile,
	sessionHoldsPrompt,
	sessionModel,
	TRANSCRIPT_MAX_BYTES,
	TRANSCRIPT_MAX_SUB_FILES,
	topTitleChanges,
} from "./session.ts";

const root = mkdtempSync(join(tmpdir(), "session-parser-"));
afterAll(() => {
	rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});
const dir = (name: string) => {
	const d = join(root, name);
	mkdirSync(d, { recursive: true });
	return d;
};

/** omp's layout: line 1 = latest title (rewritten in place), body = appended title_change history. */
const session = (dir: string, sid: string, titles: string[], extra = "") =>
	writeFileSync(
		join(dir, `2026-09-27T10-00-00-000Z_${sid}.jsonl`),
		`{"type":"title","v":1,"title":"${titles.at(-1) ?? ""}"}\n{"type":"session"}\n${extra}` +
			titles
				.map(
					(t) => `{"type":"title_change","title":"${t}"}\n{"type":"message"}\n`,
				)
				.join(""),
	);

describe("sessionFile", () => {
	test("finds `<ts>_<sessionId>.jsonl`; null id, unknown id, and missing dir give null", () => {
		const d = dir("lookup");
		writeFileSync(
			join(
				d,
				"2026-09-27T10-00-00-000Z_11110000-0000-0000-0000-000000000001.jsonl",
			),
			"{}\n",
		);
		expect(sessionFile(d, "11110000-0000-0000-0000-000000000001")).toBe(
			join(
				d,
				"2026-09-27T10-00-00-000Z_11110000-0000-0000-0000-000000000001.jsonl",
			),
		);
		expect(sessionFile(d, null)).toBe(null);
		expect(sessionFile(d, "11110000-0000-0000-0000-0000000000ff")).toBe(null);
		expect(
			sessionFile(
				join(root, "no-such-dir"),
				"11110000-0000-0000-0000-000000000001",
			),
		).toBe(null); // missing sessions dir
	});
});

describe("sessionModel", () => {
	const sid = "11110000-0000-0000-0000-000000000003";
	const model = (name: string, extra: Record<string, unknown> = {}) =>
		`${JSON.stringify({ type: "model_change", model: name, ...extra })}\n`;

	test("takes the last plain or default-role record; skips fallback and temporary switches", () => {
		const d = dir("model");
		writeFileSync(
			join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`),
			model("zai/glm-5.3-flash") +
				model("zai/glm-5.3-air", { role: "temporary" }) +
				model("anthropic/claude-haiku-4-5", {
					role: "fallback",
					resolvedModelIsFallback: true,
				}),
		);
		expect(sessionModel(d, sid)).toBe("zai/glm-5.3-flash");
	});

	test("a default-role record after a fallback record counts", () => {
		const d = dir("model-default");
		writeFileSync(
			join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`),
			model("zai/glm-5.3-flash", { role: "fallback" }) +
				model("zai/glm-5.3-flash", { role: "default" }),
		);
		expect(sessionModel(d, sid)).toBe("zai/glm-5.3-flash");
	});

	test("no model_change record, null id, or missing file gives null", () => {
		const d = dir("model-empty");
		writeFileSync(
			join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`),
			'{"type":"session"}\n{"type":"message"}\n',
		);
		expect(sessionModel(d, sid)).toBe(null);
		expect(sessionModel(d, null)).toBe(null);
		expect(sessionModel(root, sid)).toBe(null); // missing sessions dir
	});
});

describe("sessionHoldsPrompt", () => {
	const sid = "11110000-0000-0000-0000-000000000002";
	test("matches string and text-part user messages; ignores other roles and missing files", async () => {
		const d = dir("holds");
		const prompt = "line one\nline two";
		const padded = `prefix\n${prompt}`;
		writeFileSync(
			join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`),
			'{"type":"message","message":{"role":"assistant","content":"line one\\nline two"}}\n' +
				`{"type":"message","message":{"role":"user","content":${JSON.stringify(padded)}}}\n` +
				`{"type":"message","message":{"role":"user","content":[${JSON.stringify({ type: "text", text: prompt })}]}}\n`,
		);
		expect(await sessionHoldsPrompt(d, sid, prompt)).toBe(true);
		expect(await sessionHoldsPrompt(d, sid, "no such text")).toBe(false);
		expect(await sessionHoldsPrompt(root, sid, prompt)).toBe(false); // no file
		expect(await sessionHoldsPrompt(root, null, prompt)).toBe(false);
	});
});

describe("firstSessionTitle", () => {
	test("reads the session's first title; null id and missing files give null", () => {
		const d = dir("titled");
		const sid = "0123abcd-0000-1111-2222-333344445555";
		writeFileSync(
			join(d, `2026-09-26T10-00-00-000Z_${sid}.jsonl`),
			'{"type":"title","v":1,"title":"Fix the thing","updatedAt":"x","pad":"0000"}\n{"type":"session"}\n',
		);
		expect(firstSessionTitle(d, sid)).toBe("Fix the thing");
		expect(firstSessionTitle(d, "0123abcd-0000-1111-2222-33334444ffff")).toBe(
			null,
		); // no file
		expect(firstSessionTitle(d, null)).toBe(null);
	});

	test("an empty or whitespace-only session title is null", () => {
		const d = dir("untitled");
		const sid = "0123abcd-aaaa-bbbb-cccc-ddddeeeeffff";
		writeFileSync(
			join(d, `2026-09-26T10-00-01-000Z_${sid}.jsonl`),
			'{"type":"title","v":1,"title":"","pad":"0"}\n',
		);
		const sid2 = "0123abcd-aaaa-bbbb-cccc-ddddeeeefff0";
		writeFileSync(
			join(d, `2026-09-26T10-00-02-000Z_${sid2}.jsonl`),
			'{"type":"title","v":1,"title":"   ","pad":"0"}\n',
		);
		expect(firstSessionTitle(d, sid)).toBe(null);
		expect(firstSessionTitle(d, sid2)).toBe(null);
	});

	test("skips blank and nested title_changes; the first real one beats line 1", () => {
		const d = dir("history");
		const sid = "aaaa0000-0000-0000-0000-000000000001";
		expect(firstSessionTitle(d, sid)).toBe(null); // no sessions files yet
		session(d, sid, []);
		expect(firstSessionTitle(d, sid)).toBe(null); // omp hasn't titled it yet

		// Another record type with its own title, carrying the needle in nested data, must be skipped.
		const nested = `{"type":"custom","title":"Not A Title","data":{"type":"title_change","title":"Nested"}}\n`;
		session(
			d,
			sid,
			["   ", "Add Task Priority Flag", "Rebase, Verify, and Merge Branch"],
			nested,
		); // a blank change is skipped
		expect(firstSessionTitle(d, sid)).toBe("Add Task Priority Flag");
	});

	test("rescans a grown session file whose mtime did not move (Windows ms ticks)", () => {
		const d = dir("retick");
		const sid = "dddd0000-0000-0000-0000-000000000001";
		const file = join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`);
		writeFileSync(
			file,
			'{"type":"title","v":1,"title":""}\n{"type":"session"}\n',
		);
		// Pin the mtime to a whole ms: the rewrite below then lands in the same tick, as on CI.
		const tick = new Date(1727424000000);
		utimesSync(file, tick, tick);
		expect(firstSessionTitle(d, sid)).toBe(null); // empty line-1 title
		writeFileSync(
			file,
			'{"type":"title","v":1,"title":"Real Title"}\n{"type":"session"}\n{"type":"title_change","title":"Real Title"}\n',
		);
		utimesSync(file, tick, tick);
		expect(firstSessionTitle(d, sid)).toBe("Real Title");
	});

	test("reads a title_change on the last line without a trailing newline", () => {
		const d = dir("eof");
		const sid = "cccc0000-0000-0000-0000-000000000001";
		writeFileSync(
			join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`),
			`{"type":"title","v":1,"title":"Latest"}\n{"type":"session"}\n{"type":"title_change","title":"Original"}`,
		);
		expect(firstSessionTitle(d, sid)).toBe("Original");
	});

	test("each session id resolves to its own file's title", () => {
		const d = dir("follow-up");
		const parent = "bbbb0000-0000-0000-0000-000000000001";
		const child = "bbbb0000-0000-0000-0000-000000000002";
		session(d, parent, ["Add Task Priority Flag"]);
		session(d, child, ["Show Priority On Cards"]);
		expect(firstSessionTitle(d, parent)).toBe("Add Task Priority Flag");
		expect(firstSessionTitle(d, child)).toBe("Show Priority On Cards");
	});

	test("firstWorkTitle stays linear on a 1 MiB needle-dense line with no rename", () => {
		const d = dir("needle-dense");
		const sid = "eeee0000-0000-0000-0000-000000000001";
		const file = join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`);
		// One line, every needle in nested data (OTTR-1027): parsing per occurrence
		// reparses the whole line for every hit and goes quadratic on exactly this shape.
		const item = '{"type":"title_change","title":"Nested"}';
		const dense = `{"type":"custom","items":[${(item + ",").repeat(Math.ceil((1024 * 1024) / (item.length + 1)))}0]}`;
		expect(dense.includes("\n")).toBe(false);
		expect(dense.length).toBeGreaterThan(1024 * 1024);
		writeFileSync(file, `${dense}\n`);
		const start = performance.now();
		expect(firstWorkTitle(d, sid, "")).toBe(null); // only nested needles -> no rename
		// The dense-line scan pays instrumented reader work under a Stryker dry
		// run, so the bound scales there (OTTR-1423); the quadratic reparse
		// regression this pins (OTTR-1027) still fails the scaled bound.
		expect(performance.now() - start).toBeLessThan(
			isStrykerTestRun() ? 1000 : 200,
		);
		// A rename appended after the dense line still wins, and the scan reruns on growth.
		appendFileSync(file, '{"type":"title_change","title":"Real Rename"}\n');
		expect(firstWorkTitle(d, sid, "")).toBe("Real Rename");
	});
});

describe("sessionContext", () => {
	const msg = (tokens: number, epoch: number, completedAt: string) =>
		JSON.stringify({
			type: "message",
			message: {
				role: "assistant",
				provider: "zai",
				model: "glm-5.3-flash",
				timestamp: completedAt,
				completedAt,
				usage: {},
				contextSnapshot: {
					promptTokens: tokens,
					nonMessageTokens: 1,
					compactionEpoch: epoch,
				},
			},
		});

	test("returns the LAST assistant message's snapshot, skipping noise and model_usage", () => {
		const d = dir("ctx");
		const sid = "aaaa0000-0000-0000-0000-00000000000c";
		writeFileSync(
			join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`),
			`{"type":"session"}\n{"type":"model_usage","tokens":1}\n${msg(100, 0, "2026-09-27T10:00:01Z")}\nnot json\n${msg(200, 2, "2026-09-27T10:00:02Z")}\n`,
		);
		expect(sessionContext(d, sid)).toEqual({
			promptTokens: 200,
			model: "zai/glm-5.3-flash",
			compactions: 2,
			at: Date.parse("2026-09-27T10:00:02Z"),
		});
	});

	test("falls back to timestamp when completedAt is missing and tolerates unnamed models", () => {
		const d = dir("ctx-fallback");
		const sid = "aaaa0000-0000-0000-0000-00000000000f";
		const line = JSON.stringify({
			type: "message",
			message: {
				role: "assistant",
				provider: "",
				model: "glm-5.3-flash",
				timestamp: "2026-09-27T10:00:03Z",
				contextSnapshot: { promptTokens: 5 },
			},
		});
		writeFileSync(
			join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`),
			`${line}\n`,
		);
		expect(sessionContext(d, sid)).toEqual({
			promptTokens: 5,
			model: "glm-5.3-flash",
			compactions: 0,
			at: Date.parse("2026-09-27T10:00:03Z"),
		});
	});

	test("null for no file, no assistant messages, and null sessionId", () => {
		const d = dir("ctx-null");
		const sid = "aaaa0000-0000-0000-0000-00000000000n";
		writeFileSync(
			join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`),
			'{"type":"session"}\n{"type":"model_usage","tokens":1}\n',
		);
		expect(sessionContext(d, sid)).toBeNull(); // no assistant message
		expect(
			sessionContext(d, "bbbb0000-0000-0000-0000-00000000000n"),
		).toBeNull(); // no file
		expect(sessionContext(d, null)).toBeNull();
	});
});

describe("cleanTitle", () => {
	test("strips Markdown a titler model echoes; mid-title marks and plain titles stay", () => {
		expect(cleanTitle("**Task Name: OTTR-292**")).toBe("Task Name: OTTR-292");
		expect(cleanTitle("## Set up agent rules")).toBe("Set up agent rules");
		expect(cleanTitle("__Ship the fix__")).toBe("Ship the fix");
		expect(cleanTitle("`Fix` the gate")).toBe("Fix` the gate"); // leading backtick only
		// Mid-title marks are real code (`__init__`, `*args`): never stripped.
		expect(cleanTitle("Fix __init__ override")).toBe("Fix __init__ override");
		expect(cleanTitle("Handle *args forwarding")).toBe(
			"Handle *args forwarding",
		);
		expect(cleanTitle("  spaced   out  ")).toBe("spaced out");
		expect(cleanTitle("Plain title")).toBe("Plain title");
	});

	test("strips omp's card prefix when an icon heads the upper-case tag", () => {
		expect(
			cleanTitle("🩻 SKELE: Add loading skeletons to task drawer sections"),
		).toBe("Add loading skeletons to task drawer sections");
		expect(
			cleanTitle("🔌 FRAME: Close Progress Relay Socket on Frame Errors"),
		).toBe("Close Progress Relay Socket on Frame Errors");
		// The prefix match stops at the head: the inner "CI" in the remainder stays.
		expect(cleanTitle("✅ CI: Fix CI failure and merge the fix")).toBe(
			"Fix CI failure and merge the fix",
		);
		expect(cleanTitle("🃏 BOARD: Check board cards and dirty checkouts")).toBe(
			"Check board cards and dirty checkouts",
		);
	});

	test("keeps titles without a card head: no icon, or no upper-case tag with colon", () => {
		// No icon: a plain title keeps its tag, even upper-case before a colon.
		expect(cleanTitle("CI: fix flaky test")).toBe("CI: fix flaky test");
		// No upper-case tag + colon: nothing to strip, not even a lone leading icon.
		expect(cleanTitle("Add HTTP/2 support")).toBe("Add HTTP/2 support");
		expect(cleanTitle("🩻 Add loading skeletons")).toBe(
			"🩻 Add loading skeletons",
		);
	});
});

describe("readTranscript", () => {
	const sid = "88880000-0000-0000-0000-000000000001";
	const mainFile = (d: string) =>
		join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`);
	const subDir = (d: string) => join(d, `2026-09-27T10-00-00-000Z_${sid}`);

	test("reads the main transcript and its small subagent files", async () => {
		const d = dir("transcript-baseline");
		const s = subDir(d);
		session(d, sid, ["Add Task Priority Flag"]);
		mkdirSync(s, { recursive: true });
		writeFileSync(join(s, "agent-a.jsonl"), '{"type":"session"}\n');
		writeFileSync(join(s, "agent-b.jsonl"), '{"type":"session"}\n');
		const texts = await readTranscript(d, sid);
		expect(texts.complete).toBe(true);
		expect(texts.oversize).toBe(false);
		expect(texts.sessionText).toContain("Add Task Priority Flag");
		expect(texts.subagentTexts).toEqual([
			'{"type":"session"}\n',
			'{"type":"session"}\n',
		]);
		// A null id still reads as "nothing there", never as a refusal.
		expect(await readTranscript(d, null)).toEqual({
			sessionText: null,
			subagentTexts: [],
			complete: true,
			oversize: false,
		});
	});

	test("an over-cap main transcript is refused unread", async () => {
		const d = dir("transcript-main-cap");
		session(d, sid, ["Add Task Priority Flag"]);
		truncateSync(mainFile(d), TRANSCRIPT_MAX_BYTES + 1);
		expect(await readTranscript(d, sid)).toEqual({
			sessionText: null,
			subagentTexts: [],
			complete: false,
			oversize: true,
		});
	});

	test("an over-cap subagent transcript is refused unread; the main text stays", async () => {
		const d = dir("transcript-sub-cap");
		const s = subDir(d);
		session(d, sid, ["Add Task Priority Flag"]);
		mkdirSync(s, { recursive: true });
		const big = join(s, "agent-big.jsonl");
		writeFileSync(big, '{"type":"session"}\n');
		writeFileSync(join(s, "agent-ok.jsonl"), '{"type":"session"}\n');
		truncateSync(big, TRANSCRIPT_MAX_BYTES + 1);
		const texts = await readTranscript(d, sid);
		expect(texts.sessionText).toContain("Add Task Priority Flag");
		expect(texts.complete).toBe(false);
		expect(texts.oversize).toBe(true);
	});

	test("more subagent transcripts than the count cap reads none of them", async () => {
		const d = dir("transcript-count-cap");
		const s = subDir(d);
		session(d, sid, ["Add Task Priority Flag"]);
		mkdirSync(s, { recursive: true });
		for (let i = 0; i < TRANSCRIPT_MAX_SUB_FILES + 1; i++) {
			writeFileSync(join(s, `agent-${i}.jsonl`), '{"type":"session"}\n');
		}
		const texts = await readTranscript(d, sid);
		expect(texts.sessionText).toContain("Add Task Priority Flag");
		expect(texts.subagentTexts).toHaveLength(0);
		expect(texts.complete).toBe(false);
		expect(texts.oversize).toBe(true);
	});

	test("over-cap subagent bytes stop the reads", async () => {
		const d = dir("transcript-total-cap");
		const s = subDir(d);
		session(d, sid, ["Add Task Priority Flag"]);
		mkdirSync(s, { recursive: true });
		for (let i = 0; i < 5; i++) {
			// Sparse files of 63 MiB each: every one is under the per-file cap, so only
			// the total budget stops the reads (4 read = 252 MiB, the 5th refused).
			const f = join(s, `agent-${i}.jsonl`);
			writeFileSync(f, '{"type":"session"}\n');
			truncateSync(f, 63 * 1024 * 1024);
		}
		const texts = await readTranscript(d, sid);
		expect(texts.sessionText).toContain("Add Task Priority Flag");
		expect(texts.complete).toBe(false);
		expect(texts.oversize).toBe(true);
	});

	test("non-.jsonl siblings are ignored; a missing subagent folder is complete", async () => {
		const d = dir("transcript-plain");
		session(d, sid, ["Add Task Priority Flag"]); // no sibling folder
		const plain = await readTranscript(d, sid);
		expect(plain.complete).toBe(true);
		expect(plain.oversize).toBe(false);
		expect(plain.subagentTexts).toHaveLength(0);

		const d2 = dir("transcript-stray");
		session(d2, sid, ["Show Priority On Cards"]);
		mkdirSync(subDir(d2), { recursive: true });
		writeFileSync(join(subDir(d2), "notes.txt"), "not a transcript\n");
		const stray = await readTranscript(d2, sid);
		expect(stray.complete).toBe(true);
		expect(stray.oversize).toBe(false);
		expect(stray.subagentTexts).toHaveLength(0);
	});

	test.skipIf(process.platform !== "linux")(
		"a planted symlink is refused, not followed",
		async () => {
			const d = dir("transcript-symlink-main");
			session(d, sid, ["Add Task Priority Flag"]);
			const planted = mainFile(dir("transcript-symlink-main-target"));
			writeFileSync(planted, '{"type":"title","v":1,"title":"Other"}\n');
			const real = mainFile(d);
			rmSync(real);
			symlinkSync(planted, real);
			expect(await readTranscript(d, sid)).toEqual({
				sessionText: null,
				subagentTexts: [],
				complete: false,
				oversize: false,
			});

			const d2 = dir("transcript-symlink-sub");
			const s2 = subDir(d2);
			session(d2, sid, ["Add Task Priority Flag"]);
			mkdirSync(s2, { recursive: true });
			const good = join(s2, "agent-good.jsonl");
			writeFileSync(good, '{"type":"session"}\n');
			const outside = join(root, "session-parser-outside.jsonl");
			writeFileSync(outside, '{"type":"secret"}\n');
			symlinkSync(outside, join(s2, "agent-link.jsonl"));
			const texts = await readTranscript(d2, sid);
			expect(texts.sessionText).toContain("Add Task Priority Flag");
			expect(texts.subagentTexts).toEqual(['{"type":"session"}\n']);
			expect(texts.complete).toBe(false);
			expect(texts.oversize).toBe(false);
		},
	);

	// OTTR-1569: O_NOFOLLOW guards only each subagent file's last component, so a
	// planted `<ts>_<id>` symlink to another project's folder would list and read
	// that project's subagent transcripts into this session's usage totals.
	test.skipIf(process.platform !== "linux")(
		"a symlinked subagent folder is refused, not listed",
		async () => {
			const d = dir("transcript-symlink-subdir");
			session(d, sid, ["Add Task Priority Flag"]);
			// The planted target really holds a readable transcript: the refusal below
			// is the guard, not a broken fixture.
			const target = dir("transcript-symlink-subdir-target");
			const planted = join(target, "b-agent.jsonl");
			writeFileSync(planted, '{"secret":"project B subagent transcript"}\n');
			symlinkSync(target, subDir(d));
			const texts = await readTranscript(d, sid);
			expect(texts.sessionText).toContain("Add Task Priority Flag");
			expect(texts.subagentTexts).toEqual([]);
			expect(texts.complete).toBe(false);
			expect(texts.oversize).toBe(false);
		},
	);

	test("the other whole-file readers refuse an over-cap transcript gracefully", () => {
		const d = dir("transcript-overcap-readers");
		session(d, sid, ["Add Task Priority Flag"]);
		truncateSync(mainFile(d), TRANSCRIPT_MAX_BYTES + 1);
		expect(sessionModel(d, sid)).toBeNull();
	});

	test("the sync whole-file readers refuse a planted symlink, not follow it", () => {
		const d = dir("sync-symlink-main");
		const other = dir("sync-symlink-target");
		writeFileSync(
			join(other, "other-project.jsonl"),
			'{"type":"title_change","title":"OTHER PROJECT SECRET TITLE"}\n' +
				'{"type":"model_change","model":"other/leaked-model"}\n',
		);
		symlinkSync(join(other, "other-project.jsonl"), join(d, "1_abc.jsonl"));
		expect(topTitleChanges(join(d, "1_abc.jsonl"))).toEqual([]);
		expect(sessionModel(d, "abc")).toBeNull();

		// A real transcript beside the planted one still resolves normally.
		session(
			d,
			"real",
			["Real Title"],
			'{"type":"model_change","model":"real/provider-model"}\n',
		);
		expect(
			topTitleChanges(join(d, "2026-09-27T10-00-00-000Z_real.jsonl")),
		).toEqual(["Real Title"]);
		expect(sessionModel(d, "real")).toBe("real/provider-model");
	});

	test("sessionHoldsPrompt on an over-cap transcript is false", async () => {
		const d = dir("transcript-overcap-prompt");
		session(d, sid, ["Add Task Priority Flag"]);
		truncateSync(mainFile(d), TRANSCRIPT_MAX_BYTES + 1);
		expect(await sessionHoldsPrompt(d, sid, "Add Task Priority Flag")).toBe(
			false,
		);
	});

	test("firstSessionTitle on an over-cap transcript still returns the line-1 title", () => {
		const d = dir("transcript-overcap-title");
		session(d, sid, ["Add Task Priority Flag"]);
		truncateSync(mainFile(d), TRANSCRIPT_MAX_BYTES + 1);
		// topTitleChanges refuses the file -> []; the line-1 latest title is the fallback.
		expect(firstSessionTitle(d, sid)).toBe("Add Task Priority Flag");
	});
});

// OTTR-1379: the board build resolves one transcript file per card against a
// per-build snapshot of the sessions dir, so the build costs one readdirSync
// per project instead of one per card (the before profile's 78% frame).
describe("OTTR-1379 board-build dir snapshot", () => {
	test("a board build's snapshot does not see files created mid-build", () => {
		const d = dir("snapshot");
		const sid1 = "snap-0000-0000-0000-000000000001";
		const sid2 = "snap-0000-0000-0000-000000000002";
		writeFileSync(
			join(d, `2026-09-27T10-00-00-000Z_${sid1}.jsonl`),
			'{"type":"title","title":"First"}\n',
		);
		const cache: SessionDirCache = {};
		// The build's first resolution lists the dir once; the rest of the
		// build resolves against that snapshot.
		expect(firstSessionTitle(d, sid1, cache)).toBe("First");
		// A card's transcript lands mid-build (omp writes it while the build runs).
		writeFileSync(
			join(d, `2026-09-27T10-00-01-000Z_${sid2}.jsonl`),
			'{"type":"title","title":"Second"}\n',
		);
		// Inside the same build the snapshot stays still; the next build (a new
		// snapshot) sees the new transcript.
		expect(firstSessionTitle(d, sid2, cache)).toBe(null);
		expect(firstSessionTitle(d, sid2)).toBe("Second");
	});

	test("a session id holding an underscore resolves through the snapshot", () => {
		const d = dir("snapshot-underscore");
		const sid = "under_score-id";
		const f = join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`);
		writeFileSync(f, '{"type":"title","title":"Underscored"}\n');
		// The suffix map keys on the text after a name's last underscore, which is
		// not the whole suffix for this id: the snapshot must still find the file.
		expect(sessionFile(d, sid, {})).toBe(f);
		expect(firstSessionTitle(d, sid, {})).toBe("Underscored");
	});

	test("the snapshot picks the same file as the per-call lookup when two files share a session id", () => {
		const d = dir("snapshot-duplicates");
		const sid = "dup-0000-0000-0000-000000000001";
		writeFileSync(join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`), "{}\n");
		writeFileSync(join(d, `2026-09-27T10-00-01-000Z_${sid}.jsonl`), "{}\n");
		// The per-call lookup takes the first match in listing order; the snapshot
		// must not flip that to the last match.
		expect(sessionFile(d, sid, {})).toBe(sessionFile(d, sid));
	});

	test("property: the snapshot lookup always equals the per-call lookup", async () => {
		// The sessions dir is worker-writable, so file names are untrusted input to
		// the suffix map. Oracle: the uncached lookup (the pre-snapshot behavior).
		// Files are built from the id, so most runs hit a match: ids with
		// underscores, several files per id, and unrelated noise names.
		const text = (min: number, max: number) =>
			fc
				.array(fc.constantFrom("a", "b", "_", "-", "0", "Z"), {
					minLength: min,
					maxLength: max,
				})
				.map((a) => a.join(""));
		await fc.assert(
			fc.property(
				text(1, 5),
				fc.uniqueArray(text(0, 4), { minLength: 0, maxLength: 4 }),
				fc.uniqueArray(
					text(1, 8).map((n) => `${n}.jsonl`),
					{ minLength: 0, maxLength: 5 },
				),
				(sid, prefixes, noise) => {
					const d = mkdtempSync(join(root, "prop-snapshot-"));
					const names = new Set([
						...prefixes.map((p) => `${p}_${sid}.jsonl`),
						...noise,
					]);
					for (const n of names) writeFileSync(join(d, n), "{}\n");
					expect(sessionFile(d, sid, {})).toBe(sessionFile(d, sid));
				},
			),
			{ seed: 1379, numRuns: 150 },
		);
	});
});

// OTTR-1393 carried regressions from the OTTR-1379 send-backs (the moved parts
// this branch lands). The priming below goes through the board build's explicit
// snapshot (a SessionDirCache), so the stale state really stays primed while the
// fresh caller reads: a test that never retains the stale state proves nothing
// (the send-back's test-only cache resets hid it).
describe("OTTR-1393 fresh lookups for decision and capture callers", () => {
	test("sessionHoldsPrompt sees a transcript created after a primed snapshot", async () => {
		const d = dir("fresh-holds");
		const sid = "fresh-0000-0000-0000-000000000001";
		const cache: SessionDirCache = {};
		expect(sessionFile(d, sid, cache)).toBe(null); // primes the board build's (empty) snapshot
		const f = join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`);
		writeFileSync(
			f,
			'{"type":"title","title":"t"}\n{"type":"message"}\n{"type":"user","message":{"role":"user","content":"merge the branches now"}}\n',
		);
		// The resume resend guard is a decision caller: it never takes the
		// snapshot, so the primed stale state cannot hide the transcript.
		expect(await sessionHoldsPrompt(d, sid, "merge the branches now")).toBe(
			true,
		);
	});

	test("readTranscript sees a transcript created after a primed snapshot", async () => {
		const d = dir("fresh-transcript");
		const sid = "fresh-0000-0000-0000-000000000002";
		const cache: SessionDirCache = {};
		expect(sessionFile(d, sid, cache)).toBe(null); // primes the board build's (empty) snapshot
		const f = join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`);
		writeFileSync(
			f,
			'{"type":"title","title":"captured"}\n{"type":"message"}\n',
		);
		const texts = await readTranscript(d, sid);
		expect(texts.sessionText).toContain("captured");
	});

	test("firstSessionTitle reads fresh for the title-generation decision", () => {
		const d = dir("fresh-session-title");
		const sid = "fresh-0000-0000-0000-000000000003";
		const cache: SessionDirCache = {};
		expect(firstSessionTitle(d, sid, cache)).toBe(null); // primes the board build's (empty) snapshot
		const f = join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`);
		writeFileSync(
			f,
			'{"type":"title","title":"Real session name"}\n{"type":"session"}\n',
		);
		// The uncached lookup feeds the title-generation decision (store.sessionTitle
		// at the turn's first prompt): the primed snapshot cannot delay it.
		expect(firstSessionTitle(d, sid)).toBe("Real session name");
	});

	test("firstWorkTitle reads fresh for the draft-rename persistence", () => {
		const d = dir("fresh-work-title");
		const sid = "fresh-0000-0000-0000-000000000004";
		const cache: SessionDirCache = {};
		// Primed miss through the board build's snapshot, then the rename lands.
		// resolveTitle's draft branch persists the rename via writeWorkTitle: a
		// stale lookup here froze "Draft name" on the card forever (send-back 3).
		expect(firstWorkTitle(d, sid, "Draft name", cache)).toBe(null);
		const f = join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`);
		writeFileSync(
			f,
			'{"type":"title","title":"Draft name"}\n{"type":"session"}\n{"type":"title_change","title":"Real work name"}\n',
		);
		expect(firstWorkTitle(d, sid, "Draft name")).toBe("Real work name");
	});

	test("sessionModel reads a fresh listing (model lending decision)", () => {
		const d = dir("fresh-model");
		const sid = "fresh-0000-0000-0000-000000000005";
		const cache: SessionDirCache = {};
		expect(firstSessionTitle(d, sid, cache)).toBe(null); // primes the board build's (empty) snapshot
		const f = join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`);
		writeFileSync(
			f,
			'{"type":"title","title":"t"}\n{"type":"model_change","model":"zai/glm-5.3-flash"}\n',
		);
		// resolveExecModel lends the saved model from this lookup: it must see
		// the just-written transcript, not a primed snapshot.
		expect(sessionModel(d, sid)).toBe("zai/glm-5.3-flash");
	});
});

// Send-back 1 regressions on the title scans (OTTR-1393 carries them): any size
// or mtime change rescans the whole transcript, and a rewrite can preserve any
// tail bytes, so no cheap proof makes a partial rescan sound.
describe("OTTR-1393 carried title-scan regressions (send-back 1)", () => {
	test("a title_change appended after a scan is found on the next scan", () => {
		const d = dir("append-scan");
		const sid = "incr-0000-0000-0000-000000000001";
		const f = join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`);
		writeFileSync(f, '{"type":"title","title":"First"}\n{"type":"message"}\n');
		expect(firstSessionTitle(d, sid)).toBe("First");
		// Hours later the turn appended a rename: the grown file rescans on its
		// next size+mtime change and finds it.
		appendFileSync(
			f,
			'{"type":"message"}\n{"type":"title_change","title":"Renamed later"}\n',
		);
		expect(firstWorkTitle(d, sid, "First")).toBe("Renamed later");
		// An unchanged file keeps its cache hit (same answer, no rescan).
		expect(firstWorkTitle(d, sid, "First")).toBe("Renamed later");
	});

	test("a title_change whose line completed after a scan is still found", () => {
		const d = dir("partial-line-scan");
		const sid = "part-0000-0000-0000-000000000001";
		const f = join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`);
		// The previous scan ran while the writer was mid-line: the last line has no \n yet.
		writeFileSync(
			f,
			'{"type":"title","title":"First"}\n{"type":"message"}\n{"type":"mess',
		);
		expect(firstSessionTitle(d, sid)).toBe("First");
		appendFileSync(
			f,
			'age"}\n{"type":"title_change","title":"Completed line"}\n',
		);
		expect(firstWorkTitle(d, sid, "First")).toBe("Completed line");
	});

	test("a rewrite that preserves the cached tail bytes still serves fresh titles", () => {
		const d = dir("rewrite-scan");
		const sid = "rw-0000-0000-0000-0000000000001";
		const f = join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`);
		// Send-back 1, blocker 3: a boundary-checked merge treated the cached 64
		// tail bytes as proof the prefix was unchanged. This fixture preserves
		// those bytes exactly (same-length title swap at the head, the 64-byte
		// tail at the same offsets) while growing the file and renaming earlier,
		// so the broken merge served "Old title" and the full rescan must serve
		// "New title".
		const pad64 = "T".repeat(64);
		writeFileSync(
			f,
			`{"type":"title","title":"Old title"}\n{"type":"title_change","title":"Old title"}\n${pad64}`,
		);
		expect(firstSessionTitle(d, sid)).toBe("Old title");
		writeFileSync(
			f,
			`{"type":"title","title":"New title"}\n{"type":"title_change","title":"New title"}\n${pad64}\n{"type":"title_change","title":"New rename"}\n`,
		);
		expect(firstSessionTitle(d, sid)).toBe("New title");
		expect(firstWorkTitle(d, sid, "New title")).toBe("New rename");
	});

	test("a shrunken transcript rescans fully instead of serving merged titles", () => {
		const d = dir("shrink-scan");
		const sid = "shrink-0000-0000-0000-000000000001";
		const f = join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`);
		writeFileSync(
			f,
			'{"type":"title","title":"First"}\n{"type":"title_change","title":"Big history"}\n{"type":"message"}\n',
		);
		expect(firstSessionTitle(d, sid)).toBe("Big history");
		// A replaced (shorter) file: the cache must not merge the old history.
		writeFileSync(
			f,
			'{"type":"title","title":"Fresh"}\n{"type":"title_change","title":"Fresh rename"}\n',
		);
		expect(firstSessionTitle(d, sid)).toBe("Fresh rename");
	});
});

// OTTR-1442: the scan runs at the byte level (the needle is ASCII, so the byte search
// sees the same occurrences a decoded-text scan sees), and only needle-holding lines
// are decoded and parsed. These pin the byte scan against the decoded-text algorithm
// it replaced: a grown transcript's rebuild rescans whole files, so the scan shape is
// the CPU the board's rebuild pays per poll.
describe("OTTR-1442 byte-level title scan", () => {
	test("a needle inside another record's value or nested data names no title", () => {
		const d = dir("needle-value");
		const sid = "bytes-0000-0000-0000-000000000001";
		const f = join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`);
		writeFileSync(
			f,
			`${JSON.stringify({
				type: "message",
				text: 'quoted "type":"title_change" stays a message',
			})}\n` +
				`${JSON.stringify({
					type: "custom",
					data: { type: "title_change", title: "Nested" },
				})}\n` +
				`${JSON.stringify({ type: "title_change", title: "Real" })}`,
		); // last line has no trailing newline
		expect(topTitleChanges(f)).toEqual(["Real"]);
	});

	test("multi-byte titles and needle-adjacent bytes decode per line", () => {
		const d = dir("needle-utf8");
		const sid = "bytes-0000-0000-0000-000000000002";
		const f = join(d, `2026-09-27T10-00-00-000Z_${sid}.jsonl`);
		writeFileSync(
			f,
			`${JSON.stringify({
				type: "message",
				text: `日本"type":"title_change"東京`,
			})}\n` +
				`${JSON.stringify({ type: "title_change", title: "Grüße — 東京 🚀" })}\n` +
				`${JSON.stringify({ type: "title_change", title: "" })}\n` +
				`${JSON.stringify({ type: "title_change", title: "Zweite" })}\n`,
		);
		expect(topTitleChanges(f)).toEqual(["Grüße — 東京 🚀", "Zweite"]);
	});

	test("property: the byte scan always equals the decoded-text scan", async () => {
		// Oracle: the algorithm the byte scan replaced (decode whole file, split lines,
		// parse the needle-holding lines). Transcripts are worker-writable bytes, so the
		// equivalence must hold for generated record shapes: real title_change lines,
		// noise records, needles in string values and nested data, unparsable lines,
		// blank lines, a missing trailing newline, and appends after a scan.
		const referenceTitles = (bytes: Buffer): string[] => {
			const titles: string[] = [];
			const needle = '"type":"title_change"';
			for (const line of bytes.toString("utf8").split("\n")) {
				if (!line.includes(needle)) continue;
				try {
					const rec = JSON.parse(line) as { type?: unknown; title?: unknown };
					if (
						rec.type === "title_change" &&
						typeof rec.title === "string" &&
						rec.title.trim() !== ""
					)
						titles.push(rec.title);
				} catch {
					// not a whole record line
				}
			}
			return titles;
		};
		const titleArb = fc
			.array(
				fc.constantFrom(
					"a",
					" ",
					'"',
					"\\",
					"ü",
					"日",
					"🚀",
					'"type":"title_change"',
				),
				{ minLength: 0, maxLength: 8 },
			)
			.map((a) => a.join(""));
		const noiseArb = fc.constantFrom(
			'{"type":"session"}',
			"",
			'{"type":"broken","title":',
			JSON.stringify({
				type: "message",
				text: 'quoted "type":"title_change" inline',
			}),
			JSON.stringify({
				type: "custom",
				data: { type: "title_change", title: "Nested" },
			}),
			JSON.stringify({ type: "title_change", title: "  " }),
			JSON.stringify({ type: "title_change" }),
		);
		const linesArb = (min: number, max: number) =>
			fc.array(
				fc.oneof(
					titleArb.map((t) =>
						JSON.stringify({ type: "title_change", title: t }),
					),
					noiseArb,
				),
				{
					minLength: min,
					maxLength: max,
				},
			);
		await fc.assert(
			fc.property(
				linesArb(0, 12),
				linesArb(0, 6),
				fc.boolean(),
				(base, tail, dropLastNewline) => {
					const d = mkdtempSync(join(root, "prop-bytescan-"));
					const f = join(d, "2026-09-27T10-00-00-000Z_prop.jsonl");
					writeFileSync(f, base.join("\n") + (base.length > 0 ? "\n" : ""));
					expect(topTitleChanges(f)).toEqual(referenceTitles(readFileSync(f)));
					// An append after a scan rescans the grown file byte-wise.
					if (tail.length > 0) {
						appendFileSync(f, tail.join("\n") + (dropLastNewline ? "" : "\n"));
						expect(topTitleChanges(f)).toEqual(
							referenceTitles(readFileSync(f)),
						);
					}
					rmSync(d, { recursive: true, force: true });
				},
			),
			{ seed: 1379, numRuns: 150 },
		);
	});
});

// OTTR-1549: the sessions dir is worker-writable (the turn uid owns it since v0.6.0),
// so a planted FIFO must not block the board's only thread on open, and a planted
// symlink must not read another project's transcript. The readers are sync, so the
// pre-fix blocking open would hang this test process: each scenario runs the real
// exported sessionContext and firstSessionTitle in a child process bounded by
// spawnSync's 5 s timeout, and asserts null within 1 second (validation job
// val-1798076495-fa57e996 blocked 5 s on the FIFO and read the symlink's target).
describe("OTTR-1549 planted FIFO and symlink in the sessions dir", () => {
	const fifoOk =
		process.platform === "linux" &&
		spawnSync("sh", ["-c", "command -v mkfifo"]).status === 0;

	// Runtime-selected specifier (path passed to the child via env): a static import
	// cannot target the parent's file URL from inside `bun -e`.
	const sessionMod = new URL("./session.ts", import.meta.url).href;
	const READER_SCRIPT = `
		const { sessionContext, firstSessionTitle } = await import(process.env.SESSION_MOD);
		const dir = process.env.SESSIONS_DIR;
		const sid = process.env.SESSION_ID;
		const t0 = performance.now();
		const ctx = sessionContext(dir, sid);
		const ctxMs = Math.round(performance.now() - t0);
		const t1 = performance.now();
		const title = firstSessionTitle(dir, sid);
		const titleMs = Math.round(performance.now() - t1);
		console.log(JSON.stringify({ ctx, ctxMs, title, titleMs }));
	`;
	const reader = (d: string, sid: string) => {
		const p = Bun.spawnSync([process.execPath, "-e", READER_SCRIPT], {
			stdout: "pipe",
			stderr: "pipe",
			env: {
				...process.env,
				SESSION_MOD: sessionMod,
				SESSIONS_DIR: d,
				SESSION_ID: sid,
			},
			timeout: 5000,
		});
		expect(p.exitCode).toBe(0);
		return JSON.parse(p.stdout.toString()) as {
			ctx: unknown;
			ctxMs: number;
			title: unknown;
			titleMs: number;
		};
	};
	// OTTR-1578: the fd table is counted in a bare child process. bun:test opens and
	// sheds its own descriptors around a test, so an in-process count flakes (observed
	// 13 -> 11 with the leak code untouched); bare bun held 10 -> 10 exactly.
	const FD_SCRIPT = `
		const fs = await import("node:fs");
		const { sessionContext, firstSessionTitle, sessionFile } = await import(process.env.SESSION_MOD);
		const dir = process.env.SESSIONS_DIR;
		const sid = process.env.SESSION_ID;
		const before = fs.readdirSync("/proc/self/fd").length;
		let ctx, title;
		for (let i = 0; i < 50; i++) {
			ctx = sessionContext(dir, sid);
			title = firstSessionTitle(dir, sid);
		}
		const after = fs.readdirSync("/proc/self/fd").length;
		console.log(JSON.stringify({ before, after, ctx, title, file: sessionFile(dir, sid) }));
	`;

	test.skipIf(!fifoOk)(
		"a FIFO with a session-file name returns null within 1 second, never blocks",
		() => {
			const d = dir("ottr-1549-fifo");
			const f = join(d, "1_abc.jsonl");
			expect(spawnSync("mkfifo", [f]).status).toBe(0);
			expect(lstatSync(f).isFIFO()).toBe(true);
			const r = reader(d, "abc");
			expect(r.ctx).toBeNull();
			expect(r.ctxMs).toBeLessThan(1000);
			expect(r.title).toBeNull();
			expect(r.titleMs).toBeLessThan(1000);
		},
	);

	test.skipIf(!fifoOk)(
		"a symlink with a session-file name returns null, never the target's data",
		() => {
			const d = dir("ottr-1549-symlink");
			const target = join(dir("ottr-1549-symlink-target"), "9_x.jsonl");
			writeFileSync(
				target,
				'{"type":"title","v":1,"title":"OTHER PROJECT SECRET TITLE"}\n{"type":"session"}\n',
			);
			// The fixture target really holds readable data: the null below is the
			// guard, not a broken fixture.
			expect(readFileSync(target, "utf8")).toContain(
				"OTHER PROJECT SECRET TITLE",
			);
			symlinkSync(target, join(d, "1_abc.jsonl"));
			const r = reader(d, "abc");
			expect(r.ctx).toBeNull();
			expect(r.title).toBeNull();
		},
	);

	test("a symlink loop with a session-file name returns null from both readers", () => {
		const d = dir("ottr-1549-loop");
		const f = join(d, "1_abc.jsonl");
		// The target is the file name itself, so the open fails with ELOOP at once;
		// in-process is safe here because the open cannot block the test process.
		symlinkSync("1_abc.jsonl", f);
		// The refusal is observable only as null: both exported readers of
		// openTranscript (tailLines via sessionContext, latestTitle via
		// firstSessionTitle) catch every open or stat error.
		expect(sessionContext(d, "abc")).toBeNull();
		expect(firstSessionTitle(d, "abc")).toBeNull();
	});

	// OTTR-1578: a planted directory named like a session file opens fine, so the
	// refusal catch's closeSync is the only guard between every read and one leaked
	// descriptor. Both exported readers run on the board request path, so the emptied
	// catch leaks two descriptors per request; the readers answer null either way and
	// the fd table is the only observable.
	test.skipIf(process.platform !== "linux" || !existsSync("/proc/self/fd"))(
		"a planted directory leaks no descriptor across repeated reads",
		() => {
			const d = dir("ottr-1582-dir");
			mkdirSync(join(d, "1_abc.jsonl"));
			const p = Bun.spawnSync([process.execPath, "-e", FD_SCRIPT], {
				stdout: "pipe",
				stderr: "pipe",
				env: {
					...process.env,
					SESSION_MOD: sessionMod,
					SESSIONS_DIR: d,
					SESSION_ID: "abc",
				},
				timeout: 5000,
			});
			expect(p.exitCode).toBe(0);
			const r = JSON.parse(p.stdout.toString()) as {
				before: number;
				after: number;
				ctx: unknown;
				title: unknown;
				file: string | null;
			};
			// The fixture must really resolve and refuse the planted directory, or the
			// count below would hold vacuously.
			expect(r.file?.endsWith("1_abc.jsonl")).toBe(true);
			expect(r.ctx).toBeNull();
			expect(r.title).toBeNull();
			// kills: src/session.ts:228 [BlockStatement] emptied, the refusal catch skips
			// its closeSync and each read leaks one descriptor: +100 fds across the loop.
			expect(r.after).toBe(r.before);
		},
	);

	// mutation reason: src/session.ts:219 [BlockStatement] — an emptied catch turns any
	// open error into a later TypeError that the readers still catch, so both stay null.
	// mutation reason: src/session.ts:220 [EqualityOperator] — flipped, the raw ELOOP
	// error is rethrown instead of the refusal, and the readers catch both to null.
	// mutation reason: src/session.ts:220 [StringLiteral] — an empty code never matches
	// ELOOP, so the raw error is rethrown; the readers catch both to null.
	// mutation reason: src/session.ts:221 [StringLiteral] — the emptied message is caught
	// by the readers like the real one; both paths answer null.
	// mutation reason: src/session.ts:226 [StringLiteral] — the emptied message is caught
	// by the readers like the real one; both paths answer null.
	// mutation reason: src/session.ts:210-211 [LogicalOperator] — the `?? 0` fallbacks
	// hold nonzero constants on every host, so `??` -> `||` cannot change behavior.
});
