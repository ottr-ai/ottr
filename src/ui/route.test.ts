import { afterEach, expect, test } from "bun:test";
import {
	DONE_VIEW,
	donePath,
	doneSub,
	doneTaskPath,
	historyTask,
	migrateHash,
	navClick,
	projectPath,
	readPath,
	SETTINGS_HASH,
	SYSTEM_VIEW,
	settingsNavigate,
	settingsPath,
	settingsSub,
	taskPath,
	viewPath,
} from "./route.ts";

// readPath()/migrateHash()/settingsNavigate() read location and history; bun test has
// neither.
const g = globalThis as unknown as Record<string, unknown>;
const originals = {
	location: g.location,
	history: g.history,
	window: g.window,
	PopStateEvent: g.PopStateEvent,
};
let pathname = "/";
let replaced: string | null = null;
let pushed: string | null = null;
const popstateListeners = new Set<() => void>();
function install(path: string, hash = ""): void {
	pathname = path;
	replaced = null;
	pushed = null;
	popstateListeners.clear();
	g.location = { pathname, hash };
	g.history = {
		replaceState: (_s: unknown, _t: unknown, url: string) => {
			replaced = url;
		},
		pushState: (_s: unknown, _t: unknown, url: string) => {
			pushed = url;
		},
	};
	// settingsNavigate() dispatches popstate on window; a fake window with a real
	// dispatch lets a test register a listener and watch it run.
	g.window = {
		dispatchEvent: (_e: unknown) => {
			for (const l of popstateListeners) l();
			return true;
		},
	};
	g.PopStateEvent = class {
		type: string;
		constructor(type: string) {
			this.type = type;
		}
	};
}
afterEach(() => {
	for (const [key, value] of Object.entries(originals)) {
		if (value === undefined) delete g[key];
		else g[key] = value;
	}
});

// Regression (R6-3): a project name containing "%" must survive the route round-trip.
// settingsSub receives already-decoded text (readPath()'s or migrateHash()'s output); a
// second decode threw a URLError during render and blanked the board.
test("settings route decodes the project name exactly once", () => {
	const view = decodeURIComponent(`#${SETTINGS_HASH}/50%25off`.slice(1)); // decode-once output
	expect(settingsSub(view)).toEqual({ onSettings: true, project: "50%off" });
	const escaped = decodeURIComponent(`#${SETTINGS_HASH}/a%252Fb`.slice(1));
	expect(settingsSub(escaped)).toEqual({
		onSettings: true,
		project: "a%2Fb",
	});
});

test("settingsSub routes General and non-settings hashes", () => {
	expect(settingsSub("settings")).toEqual({ onSettings: true, project: null });
	expect(settingsSub("50%off")).toEqual({ onSettings: false, project: null });
	expect(settingsSub("")).toEqual({ onSettings: false, project: null });
});

test("readPath reads all six path shapes", () => {
	install("/");
	expect(readPath()).toEqual({ view: "", task: null });
	install("/projects/p1");
	expect(readPath()).toEqual({ view: "p1", task: null });
	install("/projects/p1/tasks/X");
	expect(readPath()).toEqual({ view: "p1", task: "X" });
	install("/settings");
	expect(readPath()).toEqual({ view: SETTINGS_HASH, task: null });
	install("/settings/p1");
	expect(readPath()).toEqual({ view: `${SETTINGS_HASH}/p1`, task: null });
	install("/system");
	expect(readPath()).toEqual({ view: SYSTEM_VIEW, task: null });
});

test("readPath decodes each segment exactly once", () => {
	install("/projects/50%25off");
	expect(readPath()).toEqual({ view: "50%off", task: null });
	install("/projects/50%25off/tasks/a%252Fb");
	expect(readPath()).toEqual({ view: "50%off", task: "a%2Fb" });
	install(`/${SETTINGS_HASH}/50%25off`);
	expect(readPath()).toEqual({
		view: `${SETTINGS_HASH}/50%off`,
		task: null,
	});
});

test("readPath falls back to the overview on unknown or malformed paths", () => {
	install("/projects");
	expect(readPath()).toEqual({ view: "", task: null });
	install("/projects/a/tasks");
	expect(readPath()).toEqual({ view: "", task: null });
	install(`/${SETTINGS_HASH}/a/b`);
	expect(readPath()).toEqual({ view: "", task: null });
	install("/elsewhere/50%zz");
	expect(readPath()).toEqual({ view: "", task: null });
});

test("path builders encode every segment exactly once", () => {
	expect(projectPath("50%off")).toBe("/projects/50%25off");
	expect(taskPath("50%off", "a/b")).toBe("/projects/50%25off/tasks/a%2Fb");
	expect(settingsPath(null)).toBe("/settings");
	expect(settingsPath("50%off")).toBe("/settings/50%25off");
	expect(viewPath("")).toBe("/");
	expect(viewPath("50%off")).toBe("/projects/50%25off");
	expect(viewPath(SETTINGS_HASH)).toBe("/settings");
	expect(viewPath(`${SETTINGS_HASH}/50%off`)).toBe("/settings/50%25off");
	expect(viewPath(SYSTEM_VIEW)).toBe("/system");
});

test("readPath reads both Done-by-topic page paths", () => {
	install("/projects/p/done");
	expect(readPath()).toEqual({ view: `${DONE_VIEW}/p`, task: null });
	install("/projects/p/done/tasks/OTTR-1");
	expect(readPath()).toEqual({ view: `${DONE_VIEW}/p`, task: "OTTR-1" });
});

test("viewPath round-trips the Done-by-topic page path", () => {
	install("/projects/p/done");
	expect(viewPath(readPath().view)).toBe("/projects/p/done");
	expect(donePath("p")).toBe("/projects/p/done");
	expect(doneTaskPath("p", "a/b")).toBe("/projects/p/done/tasks/a%2Fb");
	install(doneTaskPath("p", "a/b"));
	expect(readPath()).toEqual({ view: `${DONE_VIEW}/p`, task: "a/b" });
});

// A project named "done" keeps its board path; only the segment after a project names
// the page.
test("a project named done keeps its board path and has its own page", () => {
	install("/projects/done");
	expect(readPath()).toEqual({ view: "done", task: null });
	expect(viewPath("done")).toBe("/projects/done");
	install("/projects/done/done");
	expect(readPath()).toEqual({ view: "done/done", task: null });
	expect(viewPath("done/done")).toBe("/projects/done/done");
	install("/projects/done/done/tasks/X-1");
	expect(readPath()).toEqual({ view: "done/done", task: "X-1" });
	install("/projects/done/tasks/X-1");
	expect(readPath()).toEqual({ view: "done", task: "X-1" });
});

test("the Done-by-topic page decodes a project name exactly once", () => {
	const name = "a b%c";
	const path = donePath(name);
	expect(path).toBe("/projects/a%20b%25c/done");
	install(path);
	const { view } = readPath();
	expect(view).toBe(`${DONE_VIEW}/${name}`);
	expect(doneSub(view)).toBe(name);
	expect(viewPath(view)).toBe(path);
	install(doneTaskPath(name, "X-1"));
	expect(readPath()).toEqual({ view: `${DONE_VIEW}/${name}`, task: "X-1" });
});

test("doneSub names the page's project only for done/<project>", () => {
	expect(doneSub("done")).toBeNull();
	expect(doneSub("done/x")).toBe("x");
	expect(doneSub("x")).toBeNull();
	expect(doneSub(`${SETTINGS_HASH}/x`)).toBeNull();
});

test("readPath falls back to the overview on malformed Done-by-topic paths", () => {
	install("/projects/p/done/extra");
	expect(readPath()).toEqual({ view: "", task: null });
	install("/projects/p/done/tasks");
	expect(readPath()).toEqual({ view: "", task: null });
	install("/projects/p/done/other/X-1");
	expect(readPath()).toEqual({ view: "", task: null });
	install("/projects/p/done/tasks/X-1/more");
	expect(readPath()).toEqual({ view: "", task: null });
	install("/projects/%zz/done");
	expect(readPath()).toEqual({ view: "", task: null });
});

test("migrateHash rewrites the old hash URLs to paths", () => {
	// The legacy scheme only ever produced URLs at "/", so the rewrite runs there.
	install("/", "#p1");
	migrateHash();
	expect(replaced).toBe("/projects/p1");
	install("/", "#settings/a");
	migrateHash();
	expect(replaced).toBe("/settings/a");
	install("/", "#settings");
	migrateHash();
	expect(replaced).toBe("/settings");
	install("/", "");
	migrateHash();
	expect(replaced).toBeNull();
});

test("migrateHash leaves fragments on other paths alone: they are deep links now", () => {
	install("/settings", "#settings/a");
	migrateHash();
	expect(replaced).toBeNull();
	install("/settings", "#git-hosts-section");
	migrateHash();
	expect(replaced).toBeNull();
});

test("settingsNavigate pushes the exact URL and walks the popstate path", () => {
	install("/");
	const seen: string[] = [];
	popstateListeners.add(() => seen.push("pop"));
	settingsNavigate(SETTINGS_HASH, "git-hosts-section");
	expect(pushed).toBe("/settings#git-hosts-section");
	expect(seen.length).toBe(1);
});

test("settingsNavigate without a section pushes the bare settings path", () => {
	install("/");
	settingsNavigate(SETTINGS_HASH);
	expect(pushed).toBe("/settings");
});

test("settingsNavigate encodes a project view's name exactly once", () => {
	install("/");
	settingsNavigate(`${SETTINGS_HASH}/Café 2`);
	expect(pushed).toBe("/settings/Caf%C3%A9%202");
});

test("navClick leaves middle and modifier clicks to the browser", () => {
	let prevented = 0;
	let navigated: string | null = null;
	const base = {
		button: 0,
		preventDefault: () => {
			prevented++;
		},
		currentTarget: { pathname: "/projects/p1" },
	};
	navClick({ ...base, button: 1 }, (path) => {
		navigated = path;
	});
	expect(prevented).toBe(0);
	expect(navigated).toBeNull();
	navClick({ ...base, ctrlKey: true }, (path) => {
		navigated = path;
	});
	expect(prevented).toBe(0);
	expect(navigated).toBeNull();
});

test("navClick preventDefaults a plain click and navigates to the anchor's path", () => {
	let prevented = 0;
	let navigated: string | null = null;
	navClick(
		{
			button: 0,
			preventDefault: () => {
				prevented++;
			},
			currentTarget: { pathname: "/projects/p1/tasks/X" },
		},
		(path) => {
			navigated = path;
		},
	);
	expect(prevented).toBe(1);
	// The closure assigns navigated, but TS keeps the initializer's null narrowing here;
	// widen X or the string argument cannot match.
	expect(navigated).toBe<string | null>("/projects/p1/tasks/X");
});

test("historyTask takes the entry's card id first, then the path's card", () => {
	// A deep link's first entry carries no state: the path names the open card.
	expect(historyTask(null, "X")).toBe("X");
	// An entry pushed by openTask carries the card in state.
	expect(historyTask({ ompTask: "Y" }, "X")).toBe("Y");
	// Entries pushed before the path scheme carry the card in state alone.
	expect(historyTask({ ompTask: "Y" }, null)).toBe("Y");
	// Junk state falls through to the path.
	expect(historyTask({ ompTask: 5 }, "X")).toBe("X");
	expect(historyTask("card", "X")).toBe("X");
	// Neither source names a card: the drawer closes.
	expect(historyTask(null, null)).toBeNull();
});
