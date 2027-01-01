import { describe, expect, test } from "bun:test";
import { describeFinding } from "../mainCheckout.ts";
import { shortNoticeText } from "./notice.ts";

describe("shortNoticeText server labels (OTTR-1590)", () => {
	// The supervisor's server findings (src/supervisor.ts:1080,1112,1133,1142,4738)
	// and the memory-health warning (src/app.ts) reach the bell verbatim. The
	// collapsed copy must carry the finding, not stop at the bare "server:"
	// label or at the colon that ends the first clause.
	const serverNotices: Array<[string, string]> = [
		[
			// alateFindings
			"server: cannot reach the Alate service at http://alate:7531/health (EAI_AGAIN); the name alate does not resolve, so the server container is not attached to the Docker network ottr-net; the board has no Docker access, so connect it on the Docker host: docker network connect ottr-net ottr-server",
			"cannot reach the Alate service at http://alate:7531/health (EAI_AGAIN);",
		],
		[
			// storeModeFindings
			"server: the mode of /home/ottr/.tasks/board.db changed from 644 to 600 between 2026-12-24T10:00:00.000Z and 2026-12-24T11:00:00.000Z; the shared store needs 640, so turns of other uids cannot open it; the board only records the change, to find its cause",
			"the mode changed from 644 to 600 between 2026-12-24T10:00:00.000Z and 2026-12-24T11:00:00.000Z;",
		],
		[
			// serverFindings dangling link
			"server: dangling link /home/ottr/board/agent.db -> /home/ottr/board/agent.db.bak in the board home; its target is missing, so a merge turn skips it (or fails, for agent.db); remove or re-point it by hand",
			"dangling link in the board home;",
		],
		[
			// serverFindings dangling-link cap
			"server: the dangling-link check of the board home stopped at its entry cap, so later links stay unchecked; remove old files under the merge roots of the board home",
			"the dangling-link check of the board home stopped at its entry cap, so later links stay unchecked;",
		],
		[
			// the supervisor's own check failure (supervisor.ts:4738)
			"server: the host checks of the server failed: connect ECONNREFUSED 127.0.0.1:7433",
			"the host checks of the server failed: connect ECONNREFUSED 127.0.0.1:7433",
		],
		[
			// the memory-health warning (src/app.ts)
			"The omp process runs with no memory: mnemopi store not writable: /tmp/ottr-memories",
			"The omp process runs with no memory: mnemopi store not writable:",
		],
	];

	test("the server label is stripped and a colon never ends the collapsed copy", () => {
		for (const [text, want] of serverNotices) {
			const short = shortNoticeText(text);
			expect(short).not.toBe("server:");
			expect(short.length).toBeGreaterThan("server:".length);
			expect(short).toBe(want);
		}
	});

	test("a project or worker label stays, so the line says which one is at fault", () => {
		const dirty = describeFinding("ottr", {
			kind: "dirty",
			files: ["src/a.ts"],
		});
		expect(shortNoticeText(dirty)).toBe(
			"ottr: main checkout has uncommitted files:",
		);
		// The PR watcher's skip notice (src/prs.ts) and a worker finding
		// (src/supervisor.ts).
		expect(
			shortNoticeText(
				"ottr: PR #42 review skipped: the daily review limit is reached",
			),
		).toBe("ottr: PR #42 review skipped: the daily review limit is reached");
		expect(
			shortNoticeText(
				"worker-a: killed 2 processes of ended runs: 123 bun; the run cgroup outlived its run",
			),
		).toBe("worker-a: killed 2 processes of ended runs: 123 bun;");
		// A label that ends in -<number> matches the container-name shape, but
		// as the line's leading label it names who has the fault (OTTR-1626).
		expect(
			shortNoticeText(
				describeFinding("app-2", {
					kind: "dirty",
					files: ["src/a.ts"],
				}),
			),
		).toBe("app-2: main checkout has uncommitted files:");
		expect(
			shortNoticeText(
				"worker-1: killed 2 processes of ended runs: 123 bun; the run cgroup outlived its run",
			),
		).toBe("worker-1: killed 2 processes of ended runs: 123 bun;");
		// A leading label that holds "/" is a path, not a label, and still goes.
		expect(shortNoticeText("/srv/ottr-2: stale pid file 1234")).toBe(
			"stale pid file 1234",
		);
	});

	test("a prose dash stays, and only an arrow between two paths goes", () => {
		expect(shortNoticeText("The update is done - restart the board.")).toBe(
			"The update is done - restart the board.",
		);
	});

	test("a bare label with no finding after it stays whole", () => {
		expect(shortNoticeText("server:")).toBe("server:");
		expect(shortNoticeText("server: first line\nsecond line")).toBe(
			"first line",
		);
	});
});
