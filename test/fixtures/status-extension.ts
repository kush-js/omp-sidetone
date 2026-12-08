import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export default function statusFixture(pi: ExtensionAPI): void {
	pi.on("agent_start", (_event, ctx) => {
		ctx.ui.setStatus("ci-build", "CI build 42%");
		ctx.ui.setStatus("tests", "Tests 3/5");
	});
}
