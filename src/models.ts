// Model catalog (`omp models`) and role assignments (the board's omp agent config.yml —
// the board home's current agent layer when one resolves, else PI_CODING_AGENT_DIR when
// pinned, else ~/.omp/agent under the board home).

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveAgentLayer } from "./layers.ts";
import { splitLevel } from "./levels.ts";
import { agentDir, boardOmpEnv, boardOmpHome } from "./login.ts";
import { selectorError } from "./modelRoles.ts";

export interface ModelOption {
	id: string;
	selector: string;
	name: string;
	/** Context window in tokens from the omp catalog; null when absent or not a positive finite number. */
	contextWindow: number | null;
	/** OTTR-1524: set by GET /api/models when a worker cannot start this model; the reason. */
	unavailable?: string;
}
/** The chat models in `omp models --json` output; [] on junk. Shared by the board's
 *  catalog read (modelList) and the merge home's model preflight probe. */
export function parseModelOptions(out: string): ModelOption[] {
	const parsed = JSON.parse(out) as {
		models?: {
			id?: unknown;
			selector?: unknown;
			name?: unknown;
			kind?: unknown;
			contextWindow?: unknown;
		}[];
	};
	return (parsed.models ?? [])
		.filter(
			(m) =>
				m.kind === "chat" &&
				typeof m.selector === "string" &&
				m.selector.includes("/") &&
				m.selector !== "" &&
				typeof m.id === "string",
		)
		.map((m) => ({
			id: m.id as string,
			selector: m.selector as string,
			name:
				typeof m.name === "string" && m.name !== ""
					? m.name
					: (m.selector as string),
			contextWindow:
				typeof m.contextWindow === "number" &&
				Number.isFinite(m.contextWindow) &&
				m.contextWindow > 0
					? m.contextWindow
					: null,
		}));
}

let modelsCache: Promise<ModelOption[]> | null = null;
/** `omp models --json` chat catalog, cached for the process; a failed call retries on the next request. */
export function modelList(
	spawnFn: typeof spawn = spawn,
	timeoutMs = 30_000,
): Promise<ModelOption[]> {
	if (modelsCache) return modelsCache;
	const { promise, resolve } = Promise.withResolvers<ModelOption[]>();
	modelsCache = promise;
	const child = spawnFn("omp", ["models", "--json"], {
		stdio: ["ignore", "pipe", "ignore"],
		env: boardOmpEnv(),
		windowsHide: true,
	});
	let out = "";
	child.stdout.on("data", (c: Buffer) => (out += c));
	// A hung child must end the wait: kill it so `close` fires and the cache clears.
	const timer = setTimeout(() => child.kill(), timeoutMs);
	child.on("error", () => {
		clearTimeout(timer);
		modelsCache = null;
		resolve([]);
	});
	child.on("close", () => {
		clearTimeout(timer);
		try {
			resolve(parseModelOptions(out));
		} catch {
			modelsCache = null; // omp missing or junk output: Default-only picker, retry next request
			resolve([]);
		}
	});
	return promise;
}

/**
 * The board's omp agent config.yml a roles read targets: the current agent layer's copy when
 * the board home resolves one, else the flat agent dir
 * (docs/specs/agent-layer-switch.md, "Layer-following reads"). Read-only: a roles read never
 * prepares or pins. Without a layer the fallback is agentDir(): the PI_CODING_AGENT_DIR pin
 * wins over the board home's flat dir — the precedence src/login.ts documents for the agent
 * dir (R5-1).
 */
/** `omp models --json` fetched fresh: clears the process cache first, so a catalog
 *  change since boot is seen on the next read (the stale-model notice check's read;
 *  the editor's save validation keeps the cached read). */
export function freshModelList(
	spawnFn: typeof spawn = spawn,
	timeoutMs = 30_000,
): Promise<ModelOption[]> {
	modelsCache = null;
	return modelList(spawnFn, timeoutMs);
}

function defaultRolesPath(): string {
	const layer = resolveAgentLayer(boardOmpHome());
	return layer === null
		? join(agentDir(), "config.yml")
		: join(layer.dir, ".omp", "agent", "config.yml");
}

/** Role→model selectors from the board's omp agent config.yml (`modelRoles`, any `:level` thinking
 * suffix kept — omp selectors are `provider/model:level`); nonempty string values only; {} when
 * unreadable. The default path follows the board home's current agent layer when one resolves,
 * else the flat agent dir as today.
 */
export function modelRoles(
	configPath: string = defaultRolesPath(),
): Record<string, string> {
	try {
		const roles = (
			Bun.YAML.parse(readFileSync(configPath, "utf8")) as {
				modelRoles?: unknown;
			} | null
		)?.modelRoles;
		const out: Record<string, string> = {};
		if (typeof roles === "object" && roles !== null) {
			for (const [name, model] of Object.entries(roles)) {
				// "zai/glm-5.3-flash:max" stays whole — the UI defaults its thinking picker to the role's level.
				if (typeof model === "string" && model !== "") out[name] = model;
			}
		}
		return out;
	} catch {
		return {}; // no config: unmarked list
	}
}

/** Fallback chains from the same config.yml (`retry.fallbackChains`): keys whose value is a list of
 * strings only; {} when unreadable. Same default path as modelRoles(). */
export function modelFallbacks(
	configPath: string = defaultRolesPath(),
): Record<string, string[]> {
	try {
		const chains = (
			Bun.YAML.parse(readFileSync(configPath, "utf8")) as {
				retry?: { fallbackChains?: unknown } | null;
			} | null
		)?.retry?.fallbackChains;
		const out: Record<string, string[]> = {};
		if (typeof chains === "object" && chains !== null) {
			for (const [key, list] of Object.entries(chains)) {
				if (Array.isArray(list) && list.every((m) => typeof m === "string"))
					out[key] = list;
			}
		}
		return out;
	} catch {
		return {}; // no config: no chains
	}
}

/** The reason `selector` cannot be a filed card's model, or null when it can. The shape rule is
 *  the turn-start rule (src/tokens.ts: a selector with no provider part would park the card's
 *  first turn), the catalog rule is the model-roles editor's selector rule against the board's
 *  `omp models --json` selectors. A role name ("plan", "@plan") is refused: the board never
 *  resolves role names in a card's model, it stores the selector. An empty catalog (omp missing
 *  or junk output, the Default-only picker state) checks the shape only, so a broken omp never
 *  blocks card filing. Pure. */
export function cardModelError(
	selector: string,
	catalog: ReadonlySet<string>,
): string | null {
	if (selector.indexOf("/") <= 0)
		return `${selector} is not a model; omit model to use the board default, or pass provider/model such as anthropic/claude-opus-5-5`;
	if (catalog.size === 0) return null;
	const why = selectorError(selector, catalog);
	return why === null
		? null
		: `model ${selector}: ${why}. Omit model to use the board default, or pick provider/model from the New task model list`;
}

/** The selector text before `/`, lowercase; "" when there is no provider part. */
function providerOf(selector: string): string {
	const i = selector.indexOf("/");
	return i > 0 ? selector.slice(0, i).toLowerCase() : "";
}

/** One runner's own `omp models --json` chat selectors (the worker's GET /models self-report),
 *  or null when the board could not read them (unreachable, old worker, junk answer). */
export interface RunnerCatalog {
	/** The name a reason shows, e.g. "worker worker-a". */
	runner: string;
	models: readonly string[] | null;
}

/** OTTR-1524: the reason `selector` cannot start on a runner class, or null when every runner
 *  of the class with a known catalog lists it. A runner's own catalog covers only the providers
 *  its own store or env signs in; the board lends a worker turn the token of the turn model's
 *  provider (login.ts LENT_ENV), and with that token the turn's omp lists the provider's models,
 *  so a provider in `lent` never refuses. A runner whose catalog is unknown does not refuse (the
 *  turn-start park still catches it). The reason names the model and each refusing runner.
 *  Pure. */
export function runnerModelError(
	selector: string,
	runners: readonly RunnerCatalog[],
	lent: ReadonlySet<string>,
): string | null {
	const [base] = splitLevel(selector.trim());
	const provider = providerOf(base);
	if (provider === "" || lent.has(provider)) return null;
	const missing = runners
		.filter((r) => r.models !== null && !r.models.includes(base))
		.map((r) => r.runner);
	if (missing.length === 0) return null;
	return `model ${selector} cannot start on ${missing.join(", ")}: the runner's omp catalog does not list ${base}, and the board does not lend a ${provider} sign-in to worker turns. Pick another model, or sign the workers in to ${provider}`;
}

/** Levenshtein distance over lowercase strings; the closest-model hint's only metric. */
function editDistance(a: string, b: string): number {
	let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
	for (let i = 1; i <= a.length; i++) {
		const curr: number[] = [i];
		for (let j = 1; j <= b.length; j++) {
			// Both indexes are in range by construction; noUncheckedIndexedAccess
			// cannot prove it, so the reads carry the standard cast.
			const sub = (prev[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1);
			const del = (prev[j] as number) + 1;
			const ins = (curr[j - 1] as number) + 1;
			curr.push(Math.min(sub, del, ins));
		}
		prev = curr;
	}
	return prev[b.length] as number;
}

/** The catalog selector closest to a configured role selector (its thinking level ignored):
 *  a same-provider model wins over any other, then the smallest edit distance, then catalog
 *  order. Null when the catalog is empty. Pure; OTTR-1432's stale-model notice hint. */
export function closestSelector(
	configured: string,
	catalog: readonly string[],
): string | null {
	const base = splitLevel(configured)[0].toLowerCase();
	const provider = providerOf(configured);
	let best: string | null = null;
	let bestSame = false;
	let bestDistance = Number.MAX_SAFE_INTEGER;
	for (const candidate of catalog) {
		const distance = editDistance(base, candidate.toLowerCase());
		const same = provider !== "" && providerOf(candidate) === provider;
		// Strict comparisons keep the earlier candidate on a tie (catalog order).
		if (
			best === null ||
			(same && !bestSame) ||
			(same === bestSame && distance < bestDistance)
		) {
			best = candidate;
			bestSame = same;
			bestDistance = distance;
		}
	}
	return best;
}

/** One board notice per configured role whose selector the model catalog cannot resolve,
 *  by the model-roles editor's rule (an exact selector, or `<selector>:<level>` with a
 *  listed base). Role order follows the map. Each line names the role, the configured
 *  name and the closest available model. Empty when every role resolves. Pure; the
 *  empty-catalog case (the check could not run) is the caller's. */
export function unresolvedRoleNotices(
	roles: Readonly<Record<string, string>>,
	catalog: readonly ModelOption[],
): string[] {
	const selectors = catalog.map((m) => m.selector);
	const listed = new Set(selectors);
	const out: string[] = [];
	for (const [role, selector] of Object.entries(roles)) {
		const [base, level] = splitLevel(selector);
		if (listed.has(selector) || (level !== "" && listed.has(base))) continue;
		const closest = closestSelector(selector, selectors);
		const hint =
			closest === null ? "" : `; the closest available model is ${closest}`;
		out.push(
			`Model role ${role} is set to ${selector}, which the model catalog does not list${hint}. Runs on the role fail until it names a listed model (Settings → Model roles).`,
		);
	}
	return out;
}
