import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mergeRulesFindings, scanMergeRules } from "./mergeRules.ts";
import fc from "./test/properties.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "merge-rules");

describe("scanMergeRules", () => {
	test("reports each old merge-turn git step with its line", () => {
		const hits = scanMergeRules(
			"AGENTS.md",
			readFileSync(join(FIXTURES, "old-AGENTS.md"), "utf8"),
		);
		expect(hits.map((h) => [h.line, h.command])).toEqual([
			[12, "git merge --ff-only"],
			[13, "git worktree remove"],
			[13, "git branch -d"],
			[14, "git push"],
		]);
		expect(mergeRulesFindings(hits).split("\n")[0]).toBe(
			"- AGENTS.md:12 (git merge --ff-only): 3. Integrate: `cd` to the main checkout and run `git merge --ff-only <branch>`.",
		);
	});

	test("the fixed text (ottr's own merge-turn rules) reports nothing", () => {
		expect(
			scanMergeRules(
				"AGENTS.md",
				readFileSync(join(FIXTURES, "fixed-AGENTS.md"), "utf8"),
			),
		).toEqual([]);
	});

	test("git push counts only under a merge, integrate, or land heading", () => {
		const text = "## Release\nrun `git push origin v1`\n## Land it\ngit push";
		expect(scanMergeRules("CLAUDE.md", text).map((h) => h.line)).toEqual([4]);
	});

	test("a forbidding sentence is no step; a later sentence still is", () => {
		const text =
			"Never run git branch -d. Then run git branch -d <b>.\nDo not git worktree remove";
		expect(scanMergeRules("AGENTS.md", text).map((h) => h.line)).toEqual([1]);
	});

	test("a `#` line inside a code block keeps the merge section", () => {
		const text = "## Merge turn\n```sh\n# integrate\ngit push origin main\n```";
		expect(scanMergeRules("AGENTS.md", text).map((h) => h.line)).toEqual([4]);
	});

	test("property: every hit names a real line that holds its command", async () => {
		const piece = fc.constantFrom(
			"git merge --ff-only x",
			"git worktree remove y",
			"git branch -D z",
			"git push",
			"## Merge turn",
			"# Other",
			"never ",
			". ",
			"\n",
			"\r\n",
			"text",
		);
		await fc.assert(
			fc.property(fc.array(piece, { maxLength: 40 }), (parts) => {
				const text = parts.join("");
				const lines = text.split(/\r?\n/);
				for (const h of scanMergeRules("AGENTS.md", text)) {
					const line = lines[h.line - 1] ?? "";
					expect(line.trim().slice(0, 200)).toBe(h.text);
					const words = h.command.split(" ");
					expect(line.toLowerCase()).toContain(
						words.slice(0, 2).join(" ").toLowerCase(),
					);
				}
			}),
		);
	});
});
