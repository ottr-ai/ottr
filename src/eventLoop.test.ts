// OTTR-1379: the event-loop monitor's window math, the minute log threshold, the
// five-minute notice latch with its slowest route, and the clear — all driven through
// the sample() seam with a controllable clock, no real timers.
import { describe, expect, test } from "bun:test";
import {
	createEventLoopMonitor,
	LOOP_DELAY_WARN_MS,
	LOOP_SLOW_MINUTES,
	LOOP_TICK_MS,
	LOOP_WINDOW_MS,
} from "./eventLoop.ts";

describe("event loop monitor", () => {
	test("logs one line per closed minute and latches the notice after five slow minutes", () => {
		const logs: string[] = [];
		const log = console.log;
		console.log = (line: string) => logs.push(line);
		try {
			const m = createEventLoopMonitor();
			let at = 0;
			m.sample(at); // first probe only seeds the clock
			const slowStep = LOOP_TICK_MS + LOOP_DELAY_WARN_MS;
			const fastStep = LOOP_TICK_MS + 1;
			const ticks = (step: number, n = 1): void => {
				for (let i = 0; i < n; i++) {
					at += step; // every probe fires `step - LOOP_TICK_MS` late
					m.sample(at);
				}
			};
			// Five slow minutes: each probe fires 1 s late, one window per LOOP_WINDOW_MS.
			for (let w = 0; w < LOOP_SLOW_MINUTES; w++)
				ticks(slowStep, Math.ceil(LOOP_WINDOW_MS / slowStep));
			expect(m.notice()).toContain("event loop");
			expect(m.notice()).toContain("5 minutes");
			// One line per closed minute, fast minutes included.
			expect(
				logs.filter((l) => l.startsWith("event loop delay:")),
			).toHaveLength(5);
			// The sixth minute runs fast (1 ms drift per probe): the notice clears.
			ticks(fastStep, Math.ceil(LOOP_WINDOW_MS / fastStep));
			expect(m.notice()).toBe(null);
		} finally {
			console.log = log;
		}
	});

	test("the notice names the slowest route of the window", () => {
		const m = createEventLoopMonitor();
		let at = 0;
		m.sample(at);
		m.recordSlowRoute("GET /api/state", 3602, at);
		m.recordSlowRoute(
			"GET /api/projects/:project/tasks/:id/log",
			9000,
			at + 1000,
		);
		m.recordSlowRoute("POST /api/projects/:project/sync-gate", 2100, at + 2000);
		const tick = (n = 1): void => {
			for (let i = 0; i < n; i++) {
				at += LOOP_TICK_MS + LOOP_DELAY_WARN_MS;
				m.sample(at);
			}
		};
		for (let w = 0; w < LOOP_SLOW_MINUTES; w++)
			tick(LOOP_WINDOW_MS / (LOOP_TICK_MS + LOOP_DELAY_WARN_MS));
		const text = m.notice()!;
		expect(text).toContain("GET /api/projects/:project/tasks/:id/log");
		expect(text).toContain("9000 ms");
		expect(text).not.toContain("sync-gate");
	});

	test("a minute below the threshold never latches the notice", () => {
		const m = createEventLoopMonitor();
		let at = 0;
		m.sample(at);
		const tick = (n = 1): void => {
			for (let i = 0; i < n; i++) {
				at += LOOP_TICK_MS + 50; // 50 ms drift per probe: a slow tick, far below 1 s
				m.sample(at);
			}
		};
		for (let w = 0; w < LOOP_SLOW_MINUTES + 1; w++)
			tick(LOOP_WINDOW_MS / (LOOP_TICK_MS + 50));
		expect(m.notice()).toBe(null);
	});
});

// Send-back regressions (OTTR-1379): a stall outlasting several windows must
// latch the notice, and the named route must come from the trailing window.
describe("event loop monitor: long stalls and route expiry", () => {
	test("a six-minute single stall closes six windows and latches the notice", () => {
		const logs: string[] = [];
		const log = console.log;
		console.log = (line: string) => logs.push(line);
		try {
			const m = createEventLoopMonitor();
			m.sample(0); // seed
			// One probe lands six minutes late: every elapsed window was stalled.
			m.sample(6 * LOOP_WINDOW_MS);
			const text = m.notice();
			expect(text).toContain("event loop ran slow");
			expect(text).toContain("6 minutes");
			// One log line per elapsed window.
			expect(
				logs.filter((l) => l.startsWith("event loop delay:")),
			).toHaveLength(6);
		} finally {
			console.log = log;
		}
	});

	test("the notice names a route from the trailing window, not the stretch's oldest", () => {
		const m = createEventLoopMonitor();
		m.sample(0);
		m.recordSlowRoute("GET /expired", 90000, 1000);
		const step = LOOP_TICK_MS + LOOP_DELAY_WARN_MS;
		const perWindow = Math.ceil(LOOP_WINDOW_MS / step);
		// Seven slow minutes: the minute-zero route leaves the trailing window.
		let at = 0;
		for (let w = 0; w < 7; w++)
			for (let i = 0; i < perWindow; i++) {
				at += step;
				m.sample(at);
			}
		m.recordSlowRoute("GET /fresh", 2000, at);
		const text = m.notice()!;
		expect(text).toContain("GET /fresh");
		expect(text).toContain("2000 ms");
		expect(text).not.toContain("/expired");
	});

	test("a route observed after a long stall is kept, not discarded as too old", () => {
		const m = createEventLoopMonitor();
		m.sample(0);
		// A six-minute stall: one probe, then the slow-stretch routes land.
		m.sample(6 * LOOP_WINDOW_MS);
		m.recordSlowRoute("GET /after-stall", 4500, 6 * LOOP_WINDOW_MS + 1000);
		const step = LOOP_TICK_MS + LOOP_DELAY_WARN_MS;
		const perWindow = Math.ceil(LOOP_WINDOW_MS / step);
		let at = 6 * LOOP_WINDOW_MS;
		for (let w = 0; w < 4; w++)
			for (let i = 0; i < perWindow; i++) {
				at += step;
				m.sample(at);
			}
		const text = m.notice()!;
		expect(text).toContain("GET /after-stall");
		expect(text).toContain("4500 ms");
	});
});

// Send-back 2, blocker 1: a stall inside an open minute must survive until that
// minute closes — `worst` clears only at a window boundary.
describe("event loop monitor: stalls inside open minutes", () => {
	test("one 2000 ms stall per minute logs 2000 ms per window and latches the notice", () => {
		const logs: string[] = [];
		const log = console.log;
		console.log = (line: string) => logs.push(line);
		try {
			const m = createEventLoopMonitor();
			m.sample(0); // seed
			const stallProbe = 10; // the tenth probe of each minute lands 2 s late
			const step = LOOP_TICK_MS;
			const perMinute = Math.ceil(LOOP_WINDOW_MS / step);
			let at = 0;
			for (let minute = 0; minute < LOOP_SLOW_MINUTES; minute++) {
				for (let i = 0; i < perMinute; i++) {
					at += step + (i === stallProbe ? LOOP_DELAY_WARN_MS + 1000 : 0);
					m.sample(at);
				}
			}
			const minuteLogs = logs.filter((l) => l.startsWith("event loop delay:"));
			expect(minuteLogs).toHaveLength(LOOP_SLOW_MINUTES);
			for (const line of minuteLogs) expect(line).toContain("2000ms");
			const text = m.notice()!;
			expect(text).toContain("event loop ran slow");
			expect(text).toContain("2.0 s");
		} finally {
			console.log = log;
		}
	});

	// Send-back 3: a stall can end inside the next minute; that minute must log
	// the stall's remainder past the boundary (1250 ms here), not 0 — the open
	// window inherits the share of the stall interval the closes left behind.
	test("a stall spanning a boundary logs 1500 ms in the closing minute and 1250 ms in the next", () => {
		const logs: string[] = [];
		const log = console.log;
		console.log = (line: string) => logs.push(line);
		try {
			const m = createEventLoopMonitor();
			m.sample(0); // seed
			const stallProbe = 10; // the tenth probe of each slow minute lands 1.5 s late
			const step = LOOP_TICK_MS;
			const perMinute = Math.ceil(LOOP_WINDOW_MS / step);
			let at = 0;
			// Minutes 1-3: one 1500 ms stall each; each closed window logs 1500ms.
			for (let minute = 0; minute < 3; minute++) {
				for (let i = 0; i < perMinute; i++) {
					at += step + (i === stallProbe ? 1500 : 0);
					m.sample(at);
				}
			}
			// Minute 4: on-time ticks to 238250, then the tick due at 238500
			// (= 250 * 954) fires 2750 ms late at 241250, past the 240000 boundary.
			while (at < 238_250) {
				at += step;
				m.sample(at);
			}
			at += step + 2750; // due 238500, fires 241250
			m.sample(at);
			// Minute 5: on-time ticks through 300000 close the open window.
			while (at < 300_000) {
				at += step;
				m.sample(at);
			}
			const minuteLogs = logs.filter((l) => l.startsWith("event loop delay:"));
			expect(minuteLogs).toHaveLength(LOOP_SLOW_MINUTES);
			// Minute 4 logs only the stall's share inside it (240000 - 238500).
			for (let i = 0; i < 4; i++) expect(minuteLogs[i]).toContain("1500ms");
			// Minute 5 logs the stall's remainder (241250 - 240000), not 0ms.
			expect(minuteLogs[4]).toContain("1250ms");
			const text = m.notice()!;
			expect(text).toContain("event loop ran slow");
			expect(text).toContain("5 minutes");
		} finally {
			console.log = log;
		}
	});
});
