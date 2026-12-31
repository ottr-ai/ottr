// Regression guards for the documented host ripwire update (docs/WORKERS.md).
// The host command is the deliverable the operator copies, so its safety shape
// is pinned here: one URL per curl step with a named output (a brace-expanded
// URL pair under a single -O silently drops the second download), and a
// private mktemp directory with the pinned-digest check before the privileged
// install (a predictable shared /tmp path leaves a tamper window).

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const workersDoc = readFileSync(
	new URL("../docs/WORKERS.md", import.meta.url),
	"utf8",
);
const workerDockerfile = readFileSync(
	new URL("../Dockerfile.worker", import.meta.url),
	"utf8",
);

/** The fenced sh block after the host-ripwire-update sentence, or null. */
function hostUpdateBlock(doc: string): string | null {
	const start = doc.indexOf("To update the host ripwire copy");
	if (start === -1) return null;
	const open = doc.indexOf("```sh", start);
	if (open === -1) return null;
	const bodyStart = doc.indexOf("\n", open) + 1;
	const close = doc.indexOf("\n```", bodyStart);
	if (close === -1) return null;
	return doc.slice(bodyStart, close);
}

describe("the documented host ripwire update", () => {
	test("each curl step downloads one URL into a named output", () => {
		const block = hostUpdateBlock(workersDoc);
		expect(
			block,
			"the host-update block exists in docs/WORKERS.md",
		).not.toBeNull();
		const curlLines = (block ?? "")
			.split("\n")
			.filter((line) => line.includes("curl "));
		expect(curlLines.length, "the block downloads with curl").toBeGreaterThan(
			0,
		);
		for (const line of curlLines) {
			const urls = line.match(/https?:\/\/\S+/g) ?? [];
			expect(urls, `one URL per curl step: ${line}`).toHaveLength(1);
			expect(line, `named output for the download: ${line}`).toMatch(
				/(^|\s)-o\s+\S|(^|\s)-O(\s|$)/,
			);
			expect(line, `no brace-expanded URL pair: ${line}`).not.toContain("{,");
		}
	});

	test("runs in a private temp dir and verifies the pinned digest before install", () => {
		const block = hostUpdateBlock(workersDoc);
		expect(
			block,
			"the host-update block exists in docs/WORKERS.md",
		).not.toBeNull();
		const text = block ?? "";
		expect(text, "the block creates a private directory").toContain(
			"mktemp -d",
		);
		expect(text, "no shared /tmp path in the block").not.toContain("/tmp/");
		const digest = text.match(/echo "([0-9a-f]{64})  \$d\//)?.[1];
		expect(
			digest,
			"the block verifies a digest into the temp dir",
		).toBeDefined();
		const pinned = workerDockerfile.match(
			/ARG RIPWIRE_SHA256_AMD64=([0-9a-f]{64})/,
		)?.[1];
		expect(digest, "the digest equals the pinned RIPWIRE_SHA256_AMD64").toBe(
			pinned,
		);
		const version = workerDockerfile.match(/ARG RIPWIRE_VERSION=(\S+)/)?.[1];
		expect(
			text,
			"the archive URL version equals the pinned RIPWIRE_VERSION",
		).toContain(`ripwire-${version}-linux-x64.tar.gz`);
		const checkAt = text.indexOf("sha256sum -c -");
		const installAt = text.indexOf("install -m 0755");
		expect(checkAt, "the block checks a digest").toBeGreaterThanOrEqual(0);
		expect(installAt, "the block installs the binary").toBeGreaterThan(0);
		expect(installAt > checkAt, "the digest check precedes the install").toBe(
			true,
		);
		expect(text, "the install source lives in the private directory").toContain(
			'install -m 0755 "$d/',
		);
	});
});
