import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitLevel } from "./levels.ts";
import {
	cardModelError,
	closestSelector,
	modelFallbacks,
	modelRoles,
	runnerModelError,
	unresolvedRoleNotices,
} from "./models.ts";
import fc from "./test/properties.ts";

const dir = join(tmpdir(), `ottr-modelroles-${process.pid}`);
mkdirSync(dir, { recursive: true });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function config(body: string): string {
	const p = join(dir, `${Math.random().toString(36).slice(2)}.yml`);
	writeFileSync(p, body);
	return p;
}

describe("modelRoles", () => {
	test("parses every role, keeping thinking suffixes, stripping quotes", () => {
		expect(
			modelRoles(
				config(`modelRoles:
  default: zai/glm-5.3-flash:max
  smol: "openai-codex/gpt-6-luna"
  slow: anthropic/claude-opus-5-5:low
  empty:

cycleOrder:
  - smol
`),
			),
		).toEqual({
			default: "zai/glm-5.3-flash:max",
			smol: "openai-codex/gpt-6-luna",
			slow: "anthropic/claude-opus-5-5:low",
		});
	});

	test("stops at the dedent and skips comments", () => {
		expect(
			modelRoles(
				config(`# config
modelRoles:
  # a comment
  tiny: a/b

  smol: c/d
other:
  x: y
`),
			),
		).toEqual({ tiny: "a/b", smol: "c/d" });
	});

	test("parses inline comments and flow maps like real YAML", () => {
		expect(
			modelRoles(
				config(`modelRoles:
  default: zai/glm-5.3-flash:max  # daily driver
  smol: "a/b" # cheap
other: {x: "y"}
`),
			),
		).toEqual({ default: "zai/glm-5.3-flash:max", smol: "a/b" });
		expect(
			modelRoles(config("modelRoles: {default: a/b, smol: c/d}\n")),
		).toEqual({
			default: "a/b",
			smol: "c/d",
		});
	});

	test("keeps only nonempty string values", () => {
		expect(
			modelRoles(config('modelRoles: {n: 120, b: true, e: "", k: v}\n')),
		).toEqual({ k: "v" });
	});

	test("returns {} for a missing file, missing block, or empty model", () => {
		expect(modelRoles(join(dir, "missing.yml"))).toEqual({});
		expect(modelRoles(config("symbolPreset: unicode\n"))).toEqual({});
		expect(modelRoles(config("modelRoles:\n  tiny:\n"))).toEqual({});
	});
});

describe("modelFallbacks", () => {
	test("parses string lists in file order and drops other values", () => {
		const chains = modelFallbacks(
			config(`retry:
  fallbackChains:
    plan:
      - openai-codex/gpt-6.1-sol
    none: []
    # Exact-model key comment
    openai-codex/gpt-6.1-sol:
      - zai/glm-5.3:max
    scalar: a/b
    mixed: [a/b, 3]
cycleOrder:
  - smol
`),
		);
		expect(Object.entries(chains)).toEqual([
			["plan", ["openai-codex/gpt-6.1-sol"]],
			["none", []],
			["openai-codex/gpt-6.1-sol", ["zai/glm-5.3:max"]],
		]);
	});

	test("yields {} without a file, retry, or chains", () => {
		expect(modelFallbacks(join(dir, "missing.yml"))).toEqual({});
		expect(modelFallbacks(config("modelRoles: {default: a/b}\n"))).toEqual({});
		expect(modelFallbacks(config("retry:\n  fallbackChains:\n"))).toEqual({});
	});
});

describe("cardModelError", () => {
	const catalog = new Set(["zai/glm-5.3-flash", "anthropic/claude-opus-5-5"]);

	test("a selector with no provider is refused with the fix, whatever the catalog", () => {
		for (const c of [catalog, new Set<string>()]) {
			expect(cardModelError("sonic", c)).toBe(
				"sonic is not a model; omit model to use the board default, or pass provider/model such as anthropic/claude-opus-5-5",
			);
			// A role name is refused too: the board stores selectors, never role names.
			expect(cardModelError("@plan", c)).toContain("is not a model");
			expect(cardModelError("plan", c)).toContain("is not a model");
		}
	});

	test("a catalog selector passes, with or without a known thinking level", () => {
		expect(cardModelError("zai/glm-5.3-flash", catalog)).toBeNull();
		expect(cardModelError("zai/glm-5.3-flash:high", catalog)).toBeNull();
		expect(
			cardModelError("anthropic/claude-opus-5-5:medium", catalog),
		).toBeNull();
	});

	test("a shaped selector outside the catalog names it and the picker", () => {
		expect(cardModelError("zai/no-such-model", catalog)).toBe(
			"model zai/no-such-model: unknown model zai/no-such-model. Omit model to use the board default, or pick provider/model from the New task model list",
		);
		expect(cardModelError("zai/glm-5.3-flash:turbo", catalog)).toContain(
			"unknown thinking level (use one of off, minimal",
		);
	});

	test("an empty catalog checks the shape only: a broken omp never blocks filing", () => {
		expect(cardModelError("zai/anything", new Set())).toBeNull();
		expect(cardModelError("provider/model:high", new Set())).toBeNull();
	});

	test("property: accepted means shaped and catalog-backed; a known level keeps acceptance", async () => {
		const prop = fc.property(
			fc.array(
				fc.constantFrom("zai/glm-5.3-flash", "anthropic/claude-opus-5-5"),
				{ maxLength: 4 },
			),
			fc.string({ maxLength: 60 }),
			(list, s) => {
				const c: ReadonlySet<string> = new Set(list);
				const why = cardModelError(s, c);
				expect(why === null || typeof why === "string").toBe(true);
				if (why !== null) return;
				const slash = s.indexOf("/");
				expect(slash).toBeGreaterThan(0);
				if (c.size === 0) return;
				const [base, level] = splitLevel(s);
				expect(c.has(s) || (level !== "" && c.has(base))).toBe(true);
				// A known level never breaks an accepted base.
				expect(cardModelError(`${base}:high`, c)).toBeNull();
			},
		);
		await fc.assert(prop, { seed: 42, numRuns: 200 });
	});
});

describe("runnerModelError (OTTR-1524)", () => {
	const sel = "anthropic/claude-opus-5-6:medium";
	const a = { runner: "worker a", models: ["anthropic/claude-opus-5-6"] };
	const b = { runner: "worker b", models: ["anthropic/claude-opus-5-5"] };

	test("a runner whose catalog lacks the model refuses, naming the model and only that runner", () => {
		const why = runnerModelError(sel, [a, b], new Set());
		expect(why).toContain(sel);
		expect(why).toContain("cannot start on worker b:");
		expect(why).not.toContain("worker a");
	});

	test("every runner listing the base selector accepts it at any level", () => {
		expect(runnerModelError(sel, [a], new Set())).toBeNull();
		expect(
			runnerModelError("anthropic/claude-opus-5-6", [a], new Set()),
		).toBeNull();
	});

	test("a lent provider and an unknown catalog never refuse", () => {
		expect(runnerModelError(sel, [a, b], new Set(["anthropic"]))).toBeNull();
		expect(
			runnerModelError(
				sel,
				[a, { runner: "worker b", models: null }],
				new Set(),
			),
		).toBeNull();
	});

	test("property: refused exactly when a known catalog lacks the base and the provider is not lent", async () => {
		const models = ["p/m1", "p/m2", "q/m1"];
		const prop = fc.property(
			fc.array(fc.option(fc.subarray(models), { nil: null }), { maxLength: 3 }),
			fc.constantFrom(...models),
			fc.constantFrom("", ":high"),
			fc.subarray(["p", "q"]),
			(lists, base, level, lentList) => {
				const runners = lists.map((m, i) => ({
					runner: `worker w${i}`,
					models: m,
				}));
				const why = runnerModelError(base + level, runners, new Set(lentList));
				const provider = base.slice(0, base.indexOf("/"));
				const missing = runners.filter(
					(r) => r.models !== null && !r.models.includes(base),
				);
				const refuse = !lentList.includes(provider) && missing.length > 0;
				expect(why !== null).toBe(refuse);
				for (const r of missing) if (refuse) expect(why).toContain(r.runner);
			},
		);
		await fc.assert(prop, { seed: 42, numRuns: 200 });
	});
});

describe("arch-review changed-line coverage", () => {
	test("a null modelRoles block yields {}", () => {
		expect(modelRoles(config("modelRoles:\ncycleOrder:\n  - smol\n"))).toEqual(
			{},
		);
	});
	test("a non-object modelRoles block yields {}", () => {
		expect(modelRoles(config("modelRoles: just-a-string\n"))).toEqual({});
		expect(modelRoles(config("modelRoles: 42\n"))).toEqual({});
	});
});

describe("default config path", () => {
	test("without an argument, the board's pinned agent dir is read (R5-1)", () => {
		const pinned = join(tmpdir(), `ottr-modelroles-pin-${process.pid}`);
		mkdirSync(pinned, { recursive: true });
		writeFileSync(join(pinned, "config.yml"), "modelRoles: {default: pin/m}\n");
		// Layer-following read (docs/specs/agent-layer-switch.md): the board home's
		// current layer answers before the pin, so pin the board home to an empty dir
		// and the fallback path — the R5-1 pin — is what this test reads.
		const savedBoard = process.env.OTTR_BOARD_OMP_HOME;
		const savedPin = process.env.PI_CODING_AGENT_DIR;
		const home = join(dir, `flat-${Math.random().toString(36).slice(2, 8)}`);
		mkdirSync(home, { recursive: true });
		process.env.OTTR_BOARD_OMP_HOME = home;
		process.env.PI_CODING_AGENT_DIR = pinned;
		try {
			expect(modelRoles()).toEqual({ default: "pin/m" });
		} finally {
			if (savedBoard === undefined) delete process.env.OTTR_BOARD_OMP_HOME;
			else process.env.OTTR_BOARD_OMP_HOME = savedBoard;
			if (savedPin === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedPin;
		}
		rmSync(pinned, { recursive: true, force: true });
	});

	test("the default path follows the board home's current agent layer", () => {
		// Layer-following read (docs/specs/agent-layer-switch.md): the layer's copy
		// answers when the board home resolves one; read-only, so the flat file and the
		// links stay untouched. Without a link, the flat agent dir answers as today.
		const savedBoard = process.env.OTTR_BOARD_OMP_HOME;
		const savedPin = process.env.PI_CODING_AGENT_DIR;
		const h = join(dir, `layered-${Math.random().toString(36).slice(2, 8)}`);
		const layer = join(h, ".alate", "layers", "lay1");
		mkdirSync(join(layer, ".omp", "agent"), { recursive: true });
		symlinkSync(join("layers", "lay1"), join(h, ".alate", "current"));
		writeFileSync(
			join(layer, ".omp", "agent", "config.yml"),
			"modelRoles: {default: layer/model}\n",
		);
		mkdirSync(join(h, ".omp", "agent"), { recursive: true });
		writeFileSync(
			join(h, ".omp", "agent", "config.yml"),
			"modelRoles: {default: flat/model}\n",
		);
		delete process.env.PI_CODING_AGENT_DIR;
		process.env.OTTR_BOARD_OMP_HOME = h;
		try {
			expect(modelRoles()).toEqual({ default: "layer/model" });
			rmSync(join(h, ".alate", "current"));
			expect(modelRoles()).toEqual({ default: "flat/model" });
		} finally {
			if (savedBoard === undefined) delete process.env.OTTR_BOARD_OMP_HOME;
			else process.env.OTTR_BOARD_OMP_HOME = savedBoard;
			if (savedPin === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedPin;
		}
	});
});

const CATALOG = [
	"zai/glm-5.3-flash",
	"anthropic/claude-opus-5-5",
	"openai-codex/gpt-6.1-sol",
];
const opts = (selectors: string[]) =>
	selectors.map((selector) => ({
		id: selector,
		selector,
		name: selector,
		contextWindow: null,
	}));

describe("closestSelector (OTTR-1432)", () => {
	test("returns null on an empty catalog", () => {
		expect(closestSelector("zai/glm-5.3", [])).toBeNull();
	});

	test("prefers a same-provider model over a shorter distance elsewhere", () => {
		expect(closestSelector("openai-codex/gpt-6.2-sol", CATALOG)).toBe(
			"openai-codex/gpt-6.1-sol",
		);
	});

	test("ignores the configured thinking level", () => {
		expect(closestSelector("zai/glm-5.3-flash:max", CATALOG)).toBe(
			"zai/glm-5.3-flash",
		);
	});

	test("falls back to the closest across providers when no provider matches", () => {
		expect(closestSelector("qwen/qwq-x", ["aaa/x", "bbb/xy"])).toBe("aaa/x");
	});

	test("catalog order breaks distance ties", () => {
		expect(closestSelector("zai/aaaa", ["zai/aaab", "zai/aaac"])).toBe(
			"zai/aaab",
		);
	});
});

describe("unresolvedRoleNotices (OTTR-1432)", () => {
	test("an exact selector and a listed base with a level resolve", () => {
		expect(
			unresolvedRoleNotices(
				{ default: "zai/glm-5.3-flash", slow: "anthropic/claude-opus-5-5:max" },
				opts(CATALOG),
			),
		).toEqual([]);
	});

	test("one line per unresolved role, naming the role, the configured name and the closest", () => {
		expect(
			unresolvedRoleNotices(
				{
					critic: "openai-codex/gpt-6.2-sol:max",
					default: "zai/glm-5.3-flash",
				},
				opts(CATALOG),
			),
		).toEqual([
			"Model role critic is set to openai-codex/gpt-6.2-sol:max, which the model catalog does not list; the closest available model is openai-codex/gpt-6.1-sol. Runs on the role fail until it names a listed model (Settings → Model roles).",
		]);
	});

	test("a provider-less configured value still warns", () => {
		const lines = unresolvedRoleNotices(
			{ critic: "gpt-6.2-sol" },
			opts(CATALOG),
		);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("Model role critic is set to gpt-6.2-sol");
	});

	// Property: the notices follow the editor's resolution rule exactly — a role that
	// resolves (an exact selector, or a level on a listed base) never warns, every other
	// role warns once, and each line names its role and its configured selector.
	test("property: notices match the editor's resolution rule", async () => {
		const roles = fc.constantFrom("critic", "default", "smol");
		const selectors = fc.constantFrom(
			"zai/glm-5.3-flash",
			"zai/glm-5.3-flash:high",
			"zai/nope",
			"anthropic/claude-opus-5-5",
			"anthropic/claude-opus-5-5:low",
			"openai-codex/gpt-6.1-sol:xhigh",
			"nope",
		);
		await fc.assert(
			fc.property(
				fc.dictionary(roles, selectors),
				(input: Record<string, string>) => {
					const lines = unresolvedRoleNotices(input, opts(CATALOG));
					const expected = Object.entries(input).filter(([, selector]) => {
						const [base, level] = splitLevel(selector);
						return (
							!CATALOG.includes(selector) &&
							!(level !== "" && CATALOG.includes(base))
						);
					});
					expect(lines).toHaveLength(expected.length);
					for (const [role, selector] of expected) {
						const line = lines.find((l) =>
							l.startsWith(`Model role ${role} is set to `),
						);
						expect(line).toBeDefined();
						expect(line).toContain(selector);
					}
				},
			),
		);
	});

	test("property: closestSelector stays inside the catalog", async () => {
		await fc.assert(
			fc.property(
				fc.array(fc.constantFrom(...CATALOG), { maxLength: 5 }),
				fc.constantFrom(...CATALOG, "openai-codex/gpt-6.2-sol:max", "zzz"),
				(catalog: string[], configured: string) => {
					const closest = closestSelector(configured, catalog);
					if (catalog.length === 0) expect(closest).toBeNull();
					else expect(catalog).toContain(closest as string);
				},
			),
		);
	});
});
