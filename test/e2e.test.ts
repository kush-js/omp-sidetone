import { expect, test } from "bun:test";
import { join } from "node:path";
import { createMockWebhook } from "./mock-webhook";

const enabled = process.env.SIDETONE_E2E === "1";
const projectRoot = join(import.meta.dir, "..");

test.skipIf(!enabled)(
	"omp starts, updates, and kills the Sidetone Live Activity",
	async () => {
		const mock = createMockWebhook(request => {
			if (request.path.endsWith("/end")) return Response.json({ ok: true, status: "ended" });
			if (request.path.endsWith("/live-activities") && request.method === "POST") {
				return Response.json({ ok: true, activityId: "act_e2e", sequence: 0 }, { status: 201 });
			}
			if (request.method === "PATCH") return Response.json({ ok: true, sequence: 1 });
			return Response.json({ ok: true, eventId: "evt_e2e", delivered: 1 });
		});

		const proc = Bun.spawn(
			[
				"omp",
				"-p",
				"Use the bash tool to run `printf sidetone-e2e`, then reply exactly: done.",
				"--no-extensions",
				"--extension",
				projectRoot,
				"--extension",
				join(projectRoot, "test/fixtures/status-extension.ts"),
				"--no-session",
				"--no-lsp",
				"--no-skills",
				"--no-context-files",
				"--no-rules",
				"--no-title",
				"--auto-approve",
				"--max-time",
				"90s",
			],
			{
				cwd: projectRoot,
				env: {
					...process.env,
					SIDETONE_WEBHOOK_URL: mock.webhookUrl,
					SIDETONE_NOTIFY: "all",
					SIDETONE_DETAIL: "full",
					SIDETONE_MIN_UPDATE_MS: "250",
					SIDETONE_TITLE: "omp-test",
					SIDETONE_PROJECT: "omp-test",
				},
				stdout: "pipe",
				stderr: "pipe",
			},
		);

		// A hard subprocess timeout is the only reliable guard if omp itself hangs.
		const timeout = Promise.withResolvers<void>();
		const timer = setTimeout(timeout.resolve, 120_000);
		const exitCode = await Promise.race([
			proc.exited,
			timeout.promise.then(() => {
				proc.kill();
				return -1;
			}),
		]);
		clearTimeout(timer);

		const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
		try {
			expect(exitCode, `omp exited ${exitCode}\nstdout:\n${stdout}\nstderr:\n${stderr}`).toBe(0);

			const start = mock.requests.find(
				request => request.method === "POST" && request.path.endsWith("/live-activities"),
			);
			expect(start).toBeDefined();
			expect(start!.body.title).toContain("omp");

			const statusUpdate = mock.requests.find(
				request =>
					request.method === "PATCH" &&
					typeof request.body.detail === "string" &&
					request.body.detail.includes("CI build 42%") &&
					request.body.detail.includes("Tests 3/5"),
			);
			expect(statusUpdate).toBeDefined();
			expect(statusUpdate!.body.progress).toBeCloseTo(0.42);

			const end = mock.requests.find(request => request.path.endsWith("/end"));
			expect(end).toBeDefined();
			expect(end!.method).toBe("POST");
			expect(end!.body.status).toBe("Session closed");
			expect(end!.body.dismissAfterSeconds).toBe(0);

			const notification = mock.requests.find(
				request => request.method === "POST" && request.path === "/hooks/whk_test",
			);
			expect(notification).toBeDefined();
			expect(notification!.body.project).toBe("omp-test");

			const turnNotification = mock.requests.find(
				request =>
					request.method === "POST" &&
					request.path === "/hooks/whk_test" &&
					typeof request.body.summary === "string" &&
					request.body.summary.includes("Turn"),
			);
			expect(turnNotification).toBeDefined();
			expect(turnNotification!.body.summary).toMatch(/^Turn \d+ (complete|finished with errors)/);
			expect(turnNotification!.body.summary).not.toContain("omp: ");
			expect(turnNotification!.body.body).toContain("omp-test · ");
			expect(turnNotification!.body.body).not.toContain("\x1b");
		} finally {
			mock.stop();
		}
	},
	130_000,
);
