/**
 * The board leg of read_project_tree (docs/specs/project-tree-snapshot.md): resolves the
 * request's ref and answers `git archive --format=tar <sha>` of one committed tree.
 *
 * The archive runs on the sealed git path (a stub gitdir from openGitStub, like the sync
 * gate's extractSnapshot): the shared gitdir is turn-writable (R5-1), and `git archive`
 * applies conversion filters, so a planted `filter.<driver>.smudge` plus a committed
 * `.gitattributes` naming that driver would otherwise run the planted command as the
 * server uid. The stub holds no repo config and no info/attributes, so the planted driver
 * name resolves to nothing and the committed blob bytes reach the tar unchanged.
 */
import { spawn } from "node:child_process";
import { isFullSha, PROJECT_TREE_MAX_BYTES } from "./projectTree.ts";
import {
	GIT_CONFIG_PINS,
	openGitStub,
	resolveTarget,
	sealedGit,
} from "./worktree.ts";

export type ProjectTreeArchive =
	| { ok: true; sha: string; tar: Uint8Array<ArrayBuffer> }
	| { ok: false; status: 404 | 413 | 500; error: string };

/** `ref` is "main" (the project's integration target) or a hex sha that
 * projectTreeRef already accepted. */
export async function archiveProjectTree(
	checkout: string,
	ref: string,
	opts: {
		originUrl: string | null;
		targetBranch: string | null;
		originDefaultBranch: string | null;
	},
): Promise<ProjectTreeArchive> {
	let sha: string;
	if (ref === "main") {
		try {
			sha = (
				await resolveTarget(
					checkout,
					false,
					opts.originUrl,
					opts.targetBranch,
					opts.originDefaultBranch,
				)
			).sha;
		} catch (err) {
			return {
				ok: false,
				status: 404,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	} else {
		const r = await sealedGit(
			[
				"rev-parse",
				"--verify",
				"--quiet",
				"--end-of-options",
				`${ref}^{commit}`,
			],
			checkout,
		);
		const out = r.stdout.trim();
		if (r.code !== 0 || !isFullSha(out))
			return { ok: false, status: 404, error: `unknown commit ${ref}` };
		sha = out;
	}
	return await sealedArchive(checkout, sha);
}

async function sealedArchive(
	checkout: string,
	sha: string,
): Promise<ProjectTreeArchive> {
	const stub = await openGitStub(checkout, false);
	if (!("run" in stub))
		return {
			ok: false,
			status: 500,
			error: `sealed archive failed: ${stub.stderr.trim()}`,
		};
	try {
		// GIT_NO_LAZY_FETCH: a missing blob fails the archive, never a promisor
		// fetch whose transport the planted config could steer.
		const git = spawn(
			"git",
			[...stub.pins, ...GIT_CONFIG_PINS, "archive", "--format=tar", sha],
			{
				cwd: checkout,
				env: {
					PATH: process.env.PATH ?? "",
					HOME: stub.dir,
					GIT_DIR: stub.dir,
					GIT_OBJECT_DIRECTORY: stub.objectsDir,
					GIT_NO_LAZY_FETCH: "1",
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_CONFIG_NOSYSTEM: "1",
				},
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		const chunks: Buffer[] = [];
		let size = 0;
		let tooBig = false;
		let stderr = "";
		git.stdout.on("data", (chunk: Buffer) => {
			if (tooBig) return;
			size += chunk.length;
			if (size > PROJECT_TREE_MAX_BYTES) {
				tooBig = true;
				chunks.length = 0;
				git.kill();
				return;
			}
			chunks.push(chunk);
		});
		git.stderr.on("data", (chunk: Buffer) => {
			stderr = (stderr + chunk.toString()).slice(-2000);
		});
		const closed = Promise.withResolvers<number | null>();
		git.once("error", closed.reject);
		git.once("close", closed.resolve);
		const code = await closed.promise;
		if (tooBig)
			return {
				ok: false,
				status: 413,
				error: `the tree of ${sha} exceeds ${PROJECT_TREE_MAX_BYTES} bytes`,
			};
		if (code !== 0)
			return {
				ok: false,
				status: 500,
				error: `git archive exited ${code}: ${stderr.trim().slice(-500)}`,
			};
		return { ok: true, sha, tar: Buffer.concat(chunks, size) };
	} finally {
		stub.close();
	}
}
