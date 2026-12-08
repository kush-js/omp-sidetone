import { expect, test } from "bun:test";
import { prettyToolName } from "../src/format";
import { cleanNotificationText, errorExcerpt, formatNotification, prettyPreview } from "../src/notify";

test("strips terminal escapes and control bytes", () => {
	expect(cleanNotificationText("\x1b[31mred\x1b[0m text\x07")).toBe("red text");
	expect(cleanNotificationText("first\r\nsecond")).toBe("first\nsecond");
});

test("formats tool names for people", () => {
	expect(prettyToolName("bash")).toBe("Bash");
	expect(prettyToolName("web_search")).toBe("Web search");
	expect(prettyToolName("apply_patch")).toBe("Patch");
	expect(prettyToolName("mcp__github__create_issue")).toBe("Github create issue");
});

test("keeps errors readable and drops stack frames", () => {
	expect(errorExcerpt("\x1b[31mCommand failed: bun test\x1b[0m\n    at run (file.js:1:2)\nNode.js v24")).toBe(
		"Command failed: bun test",
	);
});

test("cleans markdown out of assistant previews", () => {
	expect(prettyPreview("**Done** with `parser`\n```ts\nsecret()\n```")).toBe("Done with parser");
});

test("builds a clean summary and body", () => {
	const copy = formatNotification("Turn 3 complete", {
		meta: ["1m 20s", "4 tools"],
		detail: "\x1b[32mFixed the parser.\x1b[0m",
		footer: "omp-dooku · omp-sidetone",
	});
	expect(copy.summary).toBe("Turn 3 complete · 1m 20s · 4 tools");
	expect(copy.body).toBe("Fixed the parser.\n\nomp-dooku · omp-sidetone");
});

test("falls back to the footer when there is no detail", () => {
	const copy = formatNotification("Context cleared", { footer: "omp-dooku · project" });
	expect(copy.summary).toBe("Context cleared");
	expect(copy.body).toBe("omp-dooku · project");
});
