import { existsSync } from "node:fs";

/** Apply this filter after all child environment merges. The database URL stays on the server, and the SecretBox master key unseals the whole sealed credential store: no child of the server (gate, release command, git helper, tool install) ever needs it. */
export function childDatabaseEnv(
	base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
	const env = { ...base };
	delete env.OTTR_DATABASE_URL;
	delete env.OTTR_SECRET_KEY;
	return env;
}

/**
 * The cap for one installer child (pip, dpkg/apt-get, tar/unzip), in ms. A child that never
 * exits must fail its install and release the module's install queue, not hold every later
 * install until the process restarts (OTTR-1623). The pinned download in tools.ts
 * (pinnedBytes) uses the same budget. OTTR_INSTALL_TIMEOUT_MS overrides the cap; tests set
 * a short value, and anything but a positive whole number falls back to the default.
 */
export function installTimeoutMs(): number {
	const raw = process.env.OTTR_INSTALL_TIMEOUT_MS;
	if (raw !== undefined) {
		const ms = Number(raw);
		if (Number.isInteger(ms) && ms > 0) return ms;
	}
	return 600_000;
}

/**
 * Deletes, in place, a NODE_EXTRA_CA_CERTS that names a path this host lacks.
 * omp 19.1.1 (pi-utils resolveExtraCa) exits at start with "NODE_EXTRA_CA_CERTS
 * path does not exist" for such a value, and the compose server sets the mirror
 * CA path even when the mirror profile is off and no CA file exists. An inline
 * PEM value and an existing path stay. Only for a child that runs on this host:
 * a worker resolves paths on its own filesystem.
 */
export function dropMissingExtraCa(
	env: Record<string, string | undefined>,
): void {
	const value = env.NODE_EXTRA_CA_CERTS?.trim();
	if (!value || value.includes("-----BEGIN") || existsSync(value)) return;
	delete env.NODE_EXTRA_CA_CERTS;
}

/**
 * Deletes, in place, a NODE_EXTRA_CA_CERTS path from an env that leaves this
 * host (OTTR-1531): the path names a file on this filesystem, not on the worker,
 * and a missing CA file makes every omp model call fail with "Connection error".
 * The worker supplies its own value (its container env, its per-turn mirror CA).
 * An inline PEM value names no file and stays.
 */
export function dropExtraCaPath(env: Record<string, string | undefined>): void {
	const value = env.NODE_EXTRA_CA_CERTS?.trim();
	if (!value || value.includes("-----BEGIN")) return;
	delete env.NODE_EXTRA_CA_CERTS;
}

/**
 * Deletes, in place, every credential and state-pointer name a local child must
 * never inherit. runner.ts childEnv strips this list for agent turns; the merge
 * gates (worktree.ts runMergeGates) strip it too, because they run repository
 * code in the worker-writable main checkout. One list, so both callers can
 * never drift apart.
 */
export function stripServerChildEnv(
	env: Record<string, string | undefined>,
): void {
	delete env.OTTR_DATA_DIR;
	delete env.OTTR_SERVER_DATA_DIR;
	delete env.OTTR_BACKUP_DIR;
	// Database access stays on the server; the isolated test variables still pass.
	delete env.OTTR_DATABASE_URL;
	delete env.OTTR_WORKER_URLS;
	delete env.OTTR_WORKER_TOKEN;
	// The alate bearer key drives provisioning of the agent layer every turn executes;
	// no turn ever calls alate (only the board's server-side client does), so a turn
	// that held it could rewrite the fleet's rules, skills and plugins (R5-1 class).
	delete env.ALATE_API_KEY;
	// The hosted identity-signing key: a holder forges owner/control/tenant headers.
	delete env.OTTR_HOSTED_SECRET;
	// The SecretBox master key unseals the whole sealed credential store
	// (docs/configuration.md); no turn ever needs it, and a holder could decrypt
	// the stored tokens offline.
	delete env.OTTR_SECRET_KEY;
	// Fleet memory credentials: no turn inherits the board's Hindsight tenant key or
	// URL. A hindsight deployment re-binds memory per run (memoryBinding): the child
	// gets the board's /hindsight proxy URL and a per-run token that opens only its
	// own project's bank (docs/specs/hindsight-bank-binding.md).
	for (const k of Object.keys(env))
		if (k.startsWith("HINDSIGHT_")) delete env[k];
}
