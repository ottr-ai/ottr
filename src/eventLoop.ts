// OTTR-1379: the server measures its own event loop, so an uptime jam shows on the board
// before clients time out. A cheap ticker records loop drift; each minute the server logs
// the window's worst stall; five consecutive minutes above 1 s ship one board warning
// naming the slowest api route of the window. Advisory only: the board never restarts.

/** Drift probe cadence. Four wakes a second: the probe itself must never be the load. */
export const LOOP_TICK_MS = 250;
/** One logged window. */
export const LOOP_WINDOW_MS = 60_000;
/** A minute whose worst stall reaches this counts as slow. */
export const LOOP_DELAY_WARN_MS = 1_000;
/** Consecutive slow minutes before the board warning ships. */
export const LOOP_SLOW_MINUTES = 5;
/** Slow api routes older than this leave the window. */
export const LOOP_ROUTE_WINDOW_MS = LOOP_SLOW_MINUTES * LOOP_WINDOW_MS;

export interface SlowRoute {
	pattern: string;
	ms: number;
	at: number;
}

export interface EventLoopMonitor {
	start(): void;
	stop(): void;
	/** One api-slow observation (route pattern + wall ms); feeds the notice's slowest route. */
	recordSlowRoute(pattern: string, ms: number, at?: number): void;
	/** The board warning while the last five minutes all ran slow; null otherwise. */
	notice(): string | null;
	/** One probe, as the ticker would run it. Test seam and ticker body in one. */
	sample(at?: number): void;
	/** Set by the server: fires once per notice change, so the board republishes. */
	onChange?: () => void;
}

export function createEventLoopMonitor(
	now: () => number = Date.now,
): EventLoopMonitor {
	let timer: Timer | null = null;
	/** Last probe time; the drift is how late this probe fired. */
	let last = 0;
	/** False until the first probe seeds the window clock (a boolean: epoch 0 is a
	 * valid first probe in tests, and `last === 0` would re-seed forever there). */
	let started = false;
	/** Worst single stall inside the open minute window. */
	let worst = 0;
	let windowAt = 0;
	/** Consecutive slow minutes; 0 while the last closed minute was fast. */
	let slowMinutes = 0;
	/** Worst stall seen across the current slow stretch, for the notice text. */
	let stretchWorst = 0;
	/** Slow api routes inside the trailing notice window, oldest first; the notice
	 * names the slowest entry, so observations expire with the window they
	 * served instead of living as long as the slow stretch. */
	const routes: SlowRoute[] = [];
	/** The notice text as the last consumer saw it; a change fires onChange once. */
	let lastNotice: string | null = null;

	const pruneRoutes = (at: number): void => {
		const cut = at - LOOP_ROUTE_WINDOW_MS;
		while (routes.length > 0 && (routes[0]?.at ?? 0) < cut) routes.shift();
	};

	const closeWindow = (at: number): void => {
		// The card names the delay per minute in the server log, fast minutes included.
		// A stall outlasting several windows carries the same measured drift into
		// each one (the loop was stalled throughout); the caller clears `worst`.
		console.log(`event loop delay: ${Math.round(worst)}ms`);
		if (worst >= LOOP_DELAY_WARN_MS) {
			slowMinutes++;
			stretchWorst = Math.max(stretchWorst, worst);
		} else {
			slowMinutes = 0;
			stretchWorst = 0;
		}
		// One window per call: the sample loop drives this once per elapsed
		// window, so a long stall closes them one by one.
		windowAt += LOOP_WINDOW_MS;
		pruneRoutes(at);
	};

	/** The slowest route observed inside the trailing notice window. Prunes
	 * against the last sampled clock, so a synthetic test clock prunes
	 * consistently with its own observations. */
	const slowestRoute = (): SlowRoute | null => {
		pruneRoutes(last);
		let best: SlowRoute | null = null;
		for (const r of routes) if (best === null || r.ms > best.ms) best = r;
		return best;
	};

	const notice = (): string | null => {
		if (slowMinutes < LOOP_SLOW_MINUTES) return null;
		const stall =
			stretchWorst >= 1000
				? `${(stretchWorst / 1000).toFixed(1)} s`
				: `${Math.round(stretchWorst)} ms`;
		const best = slowestRoute();
		const route =
			best === null
				? null
				: ` The slowest route was ${best.pattern} (${Math.round(best.ms)} ms).`;
		return `The board's event loop ran slow for ${slowMinutes} minutes (worst stall ${stall} in one minute).${route ?? ""} The board answers late until the stall ends.`;
	};

	const sample = (at: number = now()): void => {
		if (!started) {
			started = true;
			last = at;
			windowAt = at;
			pruneRoutes(at);
			return;
		}
		const drift = at - last - LOOP_TICK_MS;
		const due = last + LOOP_TICK_MS;
		last = at;
		// A stall can outlast several windows: close every elapsed window, and
		// credit each with its exact share of the stall interval [due, at] (the
		// probe's wait), so a stall spanning a boundary seeds the next open
		// window instead of vanishing (send-back 3: the fifth minute of a stall
		// that ended 1.25 s into it must log 1250 ms, not 0 ms).
		let closedAny = false;
		while (at - windowAt >= LOOP_WINDOW_MS) {
			const boundary = windowAt + LOOP_WINDOW_MS;
			const inWindow = Math.min(at, boundary) - Math.max(due, windowAt);
			if (inWindow > worst) worst = inWindow;
			closeWindow(at);
			closedAny = true;
		}
		if (closedAny) {
			// `worst` clears only when a window closed; the open window inherits
			// the stall's remainder past the last closed boundary. An early or
			// empty interval (due > at) seeds nothing.
			worst = due <= at ? Math.max(0, at - Math.max(due, windowAt)) : 0;
		} else if (drift > worst) {
			worst = drift;
		}
		const text = notice();
		if (text !== lastNotice) {
			lastNotice = text;
			onChangeRef?.();
		}
	};

	/** Late-bound so the server can wire app.publishSoon after createApp. */
	let onChangeRef: (() => void) | undefined;

	const recordSlowRoute = (
		pattern: string,
		ms: number,
		at: number = now(),
	): void => {
		routes.push({ pattern, ms, at });
		pruneRoutes(at);
	};

	return {
		start() {
			if (timer !== null) return;
			started = false;
			last = 0;
			worst = 0;
			windowAt = now();
			timer = setInterval(() => sample(), LOOP_TICK_MS);
			timer.unref?.();
		},
		stop() {
			if (timer === null) return;
			clearInterval(timer);
			timer = null;
		},
		recordSlowRoute,
		notice,
		sample,
		set onChange(fn: (() => void) | undefined) {
			onChangeRef = fn;
		},
	};
}

/** The monitor the running server uses. Inert until server.ts starts it; tests swap it. */
let current = createEventLoopMonitor();

export function eventLoop(): EventLoopMonitor {
	return current;
}

/** Test seam: install a monitor and return the restore function. */
export function setEventLoopMonitorForTests(
	monitor: EventLoopMonitor,
): () => void {
	const prev = current;
	current = monitor;
	return () => {
		current = prev;
	};
}
