import { expect, test } from "bun:test";

test("the README links readers to the Done-by-topic specification", async () => {
	const readme = await Bun.file(
		new URL("../README.md", import.meta.url),
	).text();
	const links = [...readme.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)].map(
		(match) => match[1],
	);
	const target = "docs/specs/done-by-topic.md";
	expect(links).toContain(target);
	expect(
		await Bun.file(new URL(`../${target}`, import.meta.url)).exists(),
	).toBe(true);
});
