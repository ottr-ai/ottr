// Guards for the documented host ripwire update (docs/WORKERS.md).
//
// Design (send-back 2): the guard parses the block the way the shell runs it —
// backslash continuations joined into one command, that command split on && into
// steps — and derives every version, digest and architecture expectation from
// the Dockerfile ARGs. Fragment checks on raw lines let shell-semantic defects
// pass: a second URL on a continuation line, -O into the current directory, a
// dry-run mktemp, a ; join that ignores a failed digest check, a stale release
// tag, a stale install path, and a wrong-architecture install. The mutation
// tests feed each defect into the same validator and require its rejection.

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

function arg(name: string): string {
	const value = workerDockerfile.match(
		new RegExp(`^ARG ${name}=(\\S+)`, "m"),
	)?.[1];
	if (value === undefined) {
		throw new Error(`Dockerfile.worker has no ARG ${name}`);
	}
	return value;
}

const pinned = {
	version: arg("RIPWIRE_VERSION"),
	shaAmd64: arg("RIPWIRE_SHA256_AMD64"),
	shaArm64: arg("RIPWIRE_SHA256_ARM64"),
};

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

/** One edit of the doc block; a missing target is a loud failure. */
function mutate(block: string, from: string, to: string): string {
	if (!block.includes(from)) {
		throw new Error(`mutation target missing: ${from}`);
	}
	return block.replace(from, to);
}

/** The block as the shell reads it: continuations joined, whitespace collapsed. */
function shellText(block: string): string {
	return block
		.replace(/\\\n\s*/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/** Every shell-semantic defect of the block the operator copies, one entry each. */
function hostUpdateBlockProblems(block: string): string[] {
	const problems: string[] = [];
	const shell = shellText(block);
	const escaped = pinned.version.replace(/\./g, "\\.");

	// The architecture comes from the host and maps like the Dockerfile; an
	// unsupported host exits before anything installs.
	if (!shell.includes('arch="$(dpkg --print-architecture)"')) {
		problems.push(
			"the command must derive the host architecture with dpkg --print-architecture",
		);
	}
	const amd64 = shell.match(/amd64\) a=x64; sha=([0-9a-f]{64}) ;;/)?.[1];
	if (amd64 === undefined) {
		problems.push("the command must map amd64 to x64 with a pinned digest");
	} else if (amd64 !== pinned.shaAmd64) {
		problems.push("the amd64 digest must equal the RIPWIRE_SHA256_AMD64 ARG");
	}
	const arm64 = shell.match(/arm64\) a=arm64; sha=([0-9a-f]{64}) ;;/)?.[1];
	if (arm64 === undefined) {
		problems.push("the command must map arm64 to arm64 with a pinned digest");
	} else if (arm64 !== pinned.shaArm64) {
		problems.push("the arm64 digest must equal the RIPWIRE_SHA256_ARM64 ARG");
	}
	if (!/\*\) echo .*exit 1 ;;/.test(shell)) {
		problems.push("the command must exit on an unsupported host architecture");
	}

	// The private directory is really created, not only printed.
	if (!shell.includes('d="$(mktemp -d)"')) {
		problems.push(
			'the command must create the private directory with d="$(mktemp -d)"',
		);
	}
	if (shell.includes("--dry-run")) {
		problems.push("the command must not pass --dry-run to mktemp");
	}

	// One && chain, so a failed digest check stops extraction and install; the
	// case body's own ; separators are not chain separators.
	const withoutCase = shell.replace(
		/case "\$arch" in [\s\S]*?esac/,
		"case-block",
	);
	if (/[;]|\|\|/.test(withoutCase)) {
		problems.push(
			"the command must chain every step with && so a failed digest check stops extraction and install",
		);
	}

	const steps = shell
		.split("&&")
		.map((step) => step.trim())
		.filter((step) => step.length > 0);
	const curlSteps = steps.filter((step) => step.startsWith("curl "));
	if (curlSteps.length !== 1) {
		problems.push("the command must have exactly one curl step");
	} else {
		const curlStep = curlSteps[0];
		if (curlStep !== undefined) {
			// The URL count is per command, after continuations are joined.
			const urls = curlStep.match(/https?:\/\/\S+/g) ?? [];
			if (urls.length !== 1) {
				problems.push("each curl step must download exactly one URL");
			}
			// The download lands in the private directory; -O would save it in the
			// current directory and the digest check would not find it.
			if (!curlStep.includes('-o "$d/') || /(^|\s)-O(\s|$)/.test(curlStep)) {
				problems.push(
					'each curl step must save its download with -o "$d/…" and must not use -O',
				);
			}
			// Release tag and file name both follow the pinned version.
			const url = new RegExp(
				`releases/download/v${escaped}/ripwire-${escaped}-linux-\\$a\\.tar\\.gz`,
			);
			if (!url.test(curlStep)) {
				problems.push(
					"the release tag and the file name must follow the pinned RIPWIRE_VERSION",
				);
			}
		}
	}

	const checkAt = steps.findIndex((step) => step.includes("sha256sum -c -"));
	const tarAt = steps.findIndex((step) => step.startsWith("tar -xzf"));
	const installAt = steps.findIndex((step) =>
		step.startsWith("install -m 0755"),
	);
	if (checkAt === -1) {
		problems.push(
			"the command must check the archive digest with sha256sum -c -",
		);
	}
	if (tarAt === -1 || installAt === -1 || checkAt === -1) {
		problems.push("the command must extract and install the archive");
	} else if (tarAt < checkAt || installAt < checkAt) {
		problems.push("the digest check must precede extraction and install");
	}

	// The full install step, with the version and the architecture from the ARGs.
	const installStep = installAt === -1 ? "" : (steps[installAt] ?? "");
	const install = new RegExp(
		`install -m 0755 "\\$d/ripwire-${escaped}-linux-\\$a/ripwire" /usr/local/bin/ripwire`,
	);
	if (!install.test(installStep)) {
		problems.push(
			'the install source must be "$d/ripwire-<version>-linux-$a/ripwire" and the target /usr/local/bin/ripwire',
		);
	}
	if (steps.at(-1) !== 'rm -rf "$d"') {
		problems.push(
			'the command must remove the private directory with rm -rf "$d"',
		);
	}
	if (block.includes("/tmp/")) {
		problems.push("the command must not reference a bare /tmp path");
	}
	return problems;
}

describe("the documented host ripwire update", () => {
	test("the block passes the guard and the sentence labels the architectures", () => {
		const block = hostUpdateBlock(workersDoc);
		expect(
			block,
			"the host-update block exists in docs/WORKERS.md",
		).not.toBeNull();
		expect(workersDoc).toContain("Linux amd64 or arm64");
		expect(hostUpdateBlockProblems(block ?? "")).toEqual([]);
	});

	test("[wrong-host-architecture] the command derives the architecture and exits on an unsupported host", () => {
		const block = hostUpdateBlock(workersDoc) ?? "";
		const silent = mutate(
			block,
			'*) echo "unsupported host architecture: $arch" >&2; exit 1 ;;',
			"*) ;;",
		);
		expect(hostUpdateBlockProblems(silent).join("\n")).toContain(
			"unsupported host architecture",
		);
		const noDpkg = mutate(block, 'arch="$(dpkg --print-architecture)" \\', "");
		expect(hostUpdateBlockProblems(noDpkg).join("\n")).toContain(
			"derive the host architecture",
		);
	});

	test("[host-download] a second URL on a continuation line fails the guard", () => {
		const block = hostUpdateBlock(workersDoc) ?? "";
		const twoUrls = mutate(
			block,
			`ripwire-${pinned.version}-linux-$a.tar.gz" \\`,
			`ripwire-${pinned.version}-linux-$a.tar.gz" \\\n    https://github.com/redhat-et/ripwire/releases/download/v0.0.1/ripwire-${pinned.version}-linux-arm64.tar.gz \\`,
		);
		expect(hostUpdateBlockProblems(twoUrls).join("\n")).toContain(
			"exactly one URL",
		);
	});

	test("[cwd-download] a curl -O download fails the guard", () => {
		const block = hostUpdateBlock(workersDoc) ?? "";
		const dashO = mutate(
			block,
			`curl -fsSL -o "$d/ripwire.tar.gz"`,
			"curl -fsSLO",
		);
		expect(hostUpdateBlockProblems(dashO).join("\n")).toContain('-o "$d/');
	});

	test("[dry-run-mktemp] a mktemp that only prints a name fails the guard", () => {
		const block = hostUpdateBlock(workersDoc) ?? "";
		const dryRun = mutate(
			block,
			'd="$(mktemp -d)"',
			'd="$(mktemp -d --dry-run)"',
		);
		expect(hostUpdateBlockProblems(dryRun).join("\n")).toContain("--dry-run");
	});

	test("[non-aborting-chain] a ; join after the digest check fails the guard", () => {
		const block = hostUpdateBlock(workersDoc) ?? "";
		const semi = mutate(block, "\n  && tar -xzf", "\n  ; tar -xzf");
		expect(hostUpdateBlockProblems(semi).join("\n")).toContain(
			"chain every step with &&",
		);
	});

	test("[stale-release-tag] a URL tag behind the pin fails the guard", () => {
		const block = hostUpdateBlock(workersDoc) ?? "";
		const staleTag = mutate(
			block,
			`releases/download/v${pinned.version}/`,
			"releases/download/v0.0.1/",
		);
		expect(hostUpdateBlockProblems(staleTag).join("\n")).toContain(
			"release tag",
		);
	});

	test("[stale-install-path] an install path behind the pin fails the guard", () => {
		const block = hostUpdateBlock(workersDoc) ?? "";
		const stalePath = mutate(
			block,
			`install -m 0755 "$d/ripwire-${pinned.version}-linux-$a/ripwire"`,
			'install -m 0755 "$d/ripwire-0.0.1-linux-$a/ripwire"',
		);
		expect(hostUpdateBlockProblems(stalePath).join("\n")).toContain(
			"install source",
		);
	});
});
