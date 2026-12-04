#!/usr/bin/env node
// Cache cap for the optional compose mirror (docs/specs/package-mirror.md).
// Compose runs this as the `mirror-janitor` service: one pass immediately, then
// one pass every six hours. A pass walks each cache volume, and when the total
// size of the regular files exceeds the cap, it unlinks the oldest-mtime files
// until the total sits at or below 80% of the cap. Cached artifacts are
// re-fetchable, so deletion is safe. Node >= 20 standard library only; one
// unreadable dir or file is logged and skipped, never crashes the loop.

import { readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const INTERVAL_MS = 6 * 60 * 60 * 1000;
const TARGET_RATIO = 0.8;

const targets = [
	{
		label: "npm",
		dir: process.env.JANITOR_NPM_DIR,
		capMb: capMb("OTTR_MIRROR_NPM_MAX_MB", 10240),
	},
	{
		label: "maven",
		dir: process.env.JANITOR_MAVEN_DIR,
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

function collect(dir, out) {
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
			collect(path, out);
		} else if (entry.isFile()) {
			try {
				const st = statSync(path);
				out.push({ path, size: st.size, mtimeMs: st.mtimeMs });
			} catch (err) {
				console.warn(`janitor: cannot stat ${path}: ${err.message}`);
			}
		}
		// Symlinks and anything else are left alone.
	}
}

function enforce({ label, dir, capMb }) {
	if (!dir) {
		console.warn(`janitor: ${label} cache dir is not set; skipping`);
		return;
	}
	const cap = capMb * 1024 * 1024;
	const files = [];
	collect(dir, files);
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
		`janitor: ${label}: ${before} -> ${after} bytes, cap ${cap} bytes, ${deleted} files deleted`,
	);
}

for (const target of targets) enforce(target);
setInterval(() => {
	for (const target of targets) enforce(target);
}, INTERVAL_MS);
