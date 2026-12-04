#!/usr/bin/env node
// Cache cap for the optional compose mirror (docs/specs/package-mirror.md).
// Compose runs this as the `mirror-janitor` service: one pass immediately, then
// one pass every six hours. A pass walks each cache volume, and when the total
// size of the eligible regular files exceeds the cap, it unlinks the
// oldest-mtime eligible files until the total sits at or below 80% of the cap.
// Eligible means the file name ends with the volume's extension allowlist: the
// janitor deletes only registry artifacts matching the allowlists and never
// touches reposilite.db, metadata, hidden or control files, because those are
// not re-fetchable. Node >= 20 standard library only; one unreadable dir or
// file is logged and skipped, never crashes the loop.

import { readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const INTERVAL_MS = 6 * 60 * 60 * 1000;
const TARGET_RATIO = 0.8;
// Deletable cache artifacts per volume, code policy (not env-configurable):
// case-sensitive lowercase suffixes matched on the file name. npm: verdaccio
// tarballs, re-fetchable from the uplink. Maven: Reposilite's documented
// proxied-artifact extensions minus .xml and generic names, so
// maven-metadata.xml, reposilite.db and every control or hidden file are
// structurally out of reach.
const NPM_ARTIFACT_EXTENSIONS = [".tgz"];
const MAVEN_ARTIFACT_EXTENSIONS = [
	".jar",
	".war",
	".aar",
	".pom",
	".module",
	".asc",
	".md5",
	".sha1",
	".sha256",
	".sha512",
];

const targets = [
	{
		label: "npm",
		dir: process.env.JANITOR_NPM_DIR,
		extensions: NPM_ARTIFACT_EXTENSIONS,
		capMb: capMb("OTTR_MIRROR_NPM_MAX_MB", 10240),
	},
	{
		label: "maven",
		dir: process.env.JANITOR_MAVEN_DIR,
		extensions: MAVEN_ARTIFACT_EXTENSIONS,
		capMb: capMb("OTTR_MIRROR_MAVEN_MAX_MB", 20480),
	},
];

function capMb(name, fallback) {
	const raw = process.env[name];
	const parsed =
		raw === undefined || raw === "" ? NaN : Number.parseInt(raw, 10);
	if (!Number.isInteger(parsed) || parsed <= 0) {
		console.warn(
			`janitor: ${name}='${raw ?? ""}' is not a positive integer; using the default ${fallback}`,
		);
		return fallback;
	}
	return parsed;
}

function collect(dir, extensions, out) {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch (err) {
		console.warn(`janitor: cannot read ${dir}: ${err.message}`);
		return;
	}
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			collect(path, extensions, out);
		} else if (
			entry.isFile() &&
			extensions.some((extension) => entry.name.endsWith(extension))
		) {
			try {
				const st = statSync(path);
				out.push({ path, size: st.size, mtimeMs: st.mtimeMs });
			} catch (err) {
				console.warn(`janitor: cannot stat ${path}: ${err.message}`);
			}
		}
		// Symlinks, non-artifact files and anything else are left alone.
	}
}

function enforce({ label, dir, extensions, capMb }) {
	if (!dir) {
		console.warn(`janitor: ${label} cache dir is not set; skipping`);
		return;
	}
	const cap = capMb * 1024 * 1024;
	const files = [];
	collect(dir, extensions, files);
	const before = files.reduce((sum, file) => sum + file.size, 0);
	let deleted = 0;
	let after = before;
	if (after > cap) {
		// Oldest mtime first; stop at 80% of the cap.
		files.sort((a, b) => a.mtimeMs - b.mtimeMs);
		const floor = Math.floor(cap * TARGET_RATIO);
		for (const file of files) {
			if (after <= floor) break;
			try {
				unlinkSync(file.path);
				after -= file.size;
				deleted += 1;
			} catch (err) {
				console.warn(`janitor: cannot delete ${file.path}: ${err.message}`);
			}
		}
	}
	console.log(
		`janitor: ${label}: eligible ${before} -> ${after} bytes (cap ${cap}), ${deleted} files deleted`,
	);
}

// One janitor pass over every cache volume.
export function runPass() {
	for (const target of targets) enforce(target);
}

// The compose entrypoint runs this file directly (`node /janitor.mjs`).
// `import.meta.main` is Bun's flag; Node >= 20 identifies its entry by argv.
const isEntrypoint =
	import.meta.main === true ||
	(process.argv[1] !== undefined &&
		import.meta.url === pathToFileURL(process.argv[1]).href);

if (isEntrypoint) {
	runPass();
	setInterval(runPass, INTERVAL_MS);
}
