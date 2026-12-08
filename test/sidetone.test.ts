import { expect, test } from "bun:test";
import {
	joinStatusBoard,
	parseProgress,
	summarizeTodos,
	todoPhasesFromDetails,
	todoPhasesFromEntry,
	todoProgressLine,
} from "../src/format";
import { ActivityController, SidetoneClient } from "../src/sidetone";
import { createMockWebhook as mockWebhook } from "./mock-webhook";

test("drives a live activity from start through update to end", async () => {
	const mock = mockWebhook(request => {
		if (request.path.endsWith("/live-activities") && request.method === "POST") {
			return Response.json({ ok: true, activityId: "act_test", sequence: 0 }, { status: 201 });
		}
		if (request.method === "PATCH") return Response.json({ ok: true, sequence: 1 });
		if (request.path.endsWith("/end")) return Response.json({ ok: true, status: "ended" });
		return Response.json({ ok: true });
	});

	try {
		const client = new SidetoneClient(mock.webhookUrl);
		const activity = new ActivityController(client, { key: "session-1", minUpdateIntervalMs: 0 });

		activity.set({
			title: "omp · demo",
			status: "Working",
			detail: "bash: bun test",
			progress: 0.4,
			symbol: "code",
		});
		await activity.flush();

		expect(mock.requests).toHaveLength(1);
		const start = mock.requests[0]!;
		expect(start.method).toBe("POST");
		expect(start.path).toBe("/hooks/whk_test/live-activities");
		expect(start.body.key).toBe("session-1");
		expect(start.body.status).toBe("Working");
		expect(start.body.detail).toBe("bash: bun test");
		expect(start.body.progress).toBe(0.4);
		expect(start.headers.get("Idempotency-Key")).toContain("start-0");

		activity.set({
			title: "omp · demo",
			status: "Idle",
			detail: "Turn complete",
			progress: 1,
			symbol: "success",
		});
		await activity.flush();

		expect(mock.requests).toHaveLength(2);
		const update = mock.requests[1]!;
		expect(update.method).toBe("PATCH");
		expect(update.path).toBe("/hooks/whk_test/live-activities/act_test");
		expect(update.body.status).toBe("Idle");
		expect(update.body.progress).toBe(1);

		await activity.end({ status: "Session closed" });

		expect(mock.requests).toHaveLength(3);
		const end = mock.requests[2]!;
		expect(end.method).toBe("POST");
		expect(end.path).toBe("/hooks/whk_test/live-activities/act_test/end");
		expect(end.body.status).toBe("Session closed");
		expect(end.body.dismissAfterSeconds).toBe(0);
		expect(activity.activityId).toBeUndefined();
	} finally {
		mock.stop();
	}
});

test("adopts the activity returned by an active-activity conflict", async () => {
	const mock = mockWebhook(request => {
		if (request.path.endsWith("/live-activities") && request.method === "POST") {
			return Response.json(
				{ ok: false, error: "already active", code: "ACTIVE_ACTIVITY_CONFLICT", activityId: "act_existing" },
				{ status: 409 },
			);
		}
		if (request.method === "PATCH") return Response.json({ ok: true, sequence: 2 });
		return Response.json({ ok: true });
	});

	try {
		const activity = new ActivityController(new SidetoneClient(mock.webhookUrl), {
			key: "session-2",
			minUpdateIntervalMs: 0,
		});
		activity.set({ title: "omp · demo", status: "Working", detail: "editing src/index.ts" });
		await activity.flush();

		expect(mock.requests).toHaveLength(2);
		expect(mock.requests[0]!.method).toBe("POST");
		expect(mock.requests[1]!.method).toBe("PATCH");
		expect(mock.requests[1]!.path).toBe("/hooks/whk_test/live-activities/act_existing");
		expect(activity.activityId).toBe("act_existing");
	} finally {
		mock.stop();
	}
});

test("marks the activity unavailable when no device accepts it", async () => {
	let unavailable = "";
	const mock = mockWebhook(() =>
		Response.json(
			{
				ok: true,
				activityId: "act_none",
				status: "failed",
				accepted: 0,
				failed: 1,
				message: "No Live Activity-capable iOS devices accepted the request.",
			},
			{ status: 201 },
		),
	);
	try {
		const activity = new ActivityController(new SidetoneClient(mock.webhookUrl), {
			key: "session-unavailable",
			minUpdateIntervalMs: 0,
			onUnavailable: message => {
				unavailable = message;
			},
		});
		activity.set({ title: "omp · demo", status: "Working" });
		await activity.flush();
		expect(unavailable).toContain("No Live Activity-capable");
		expect(activity.active).toBe(false);
		expect(activity.activityId).toBeUndefined();
		expect(mock.requests).toHaveLength(1);
	} finally {
		mock.stop();
	}
});

test("restarts the activity so a dismissed card comes back", async () => {
	let starts = 0;
	const mock = mockWebhook(request => {
		if (request.path.endsWith("/end")) return Response.json({ ok: true, status: "ended" });
		if (request.path.endsWith("/live-activities") && request.method === "POST") {
			starts++;
			return Response.json({ ok: true, activityId: `act_${starts}`, sequence: 0 }, { status: 201 });
		}
		if (request.method === "PATCH") return Response.json({ ok: true, sequence: 1 });
		return Response.json({ ok: true });
	});

	try {
		const activity = new ActivityController(new SidetoneClient(mock.webhookUrl), {
			key: "session-reopen",
			minUpdateIntervalMs: 0,
		});
		activity.set({ title: "omp · demo", status: "Idle", detail: "Turn complete" });
		await activity.flush();
		expect(activity.activityId).toBe("act_1");

		await activity.restart({
			title: "omp · demo",
			status: "Working",
			detail: "Prompt received",
			progress: null,
		});
		await activity.flush();

		expect(mock.requests.filter(request => request.method === "POST" && request.path.endsWith("/live-activities"))).toHaveLength(2);
		const end = mock.requests.find(request => request.path.endsWith("/end"));
		expect(end).toBeDefined();
		expect(end!.body.dismissAfterSeconds).toBe(0);
		expect(activity.activityId).toBe("act_2");
	} finally {
		mock.stop();
	}
});

test("ends an activity even when the start is still in flight", async () => {
	const startReceived = Promise.withResolvers<void>();
	const releaseStart = Promise.withResolvers<void>();
	const mock = mockWebhook(async request => {
		if (request.path.endsWith("/live-activities") && request.method === "POST") {
			startReceived.resolve();
			await releaseStart.promise;
			return Response.json({ ok: true, activityId: "act_slow", sequence: 0 }, { status: 201 });
		}
		if (request.path.endsWith("/end")) return Response.json({ ok: true, status: "ended" });
		return Response.json({ ok: true });
	});

	try {
		const activity = new ActivityController(new SidetoneClient(mock.webhookUrl), {
			key: "session-3",
			minUpdateIntervalMs: 0,
		});
		activity.set({ title: "omp · demo", status: "Ready", detail: "starting" });
		const starting = activity.flush();
		await startReceived.promise;
		const ending = activity.end({ status: "Session closed" });
		releaseStart.resolve();
		await Promise.all([starting, ending]);

		const end = mock.requests.find(request => request.path.endsWith("/end"));
		expect(end).toBeDefined();
		expect(end!.body.status).toBe("Session closed");
		expect(end!.body.dismissAfterSeconds).toBe(0);
	} finally {
		mock.stop();
	}
});

test("packs concurrent statuses into one detail line", () => {
	expect(joinStatusBoard([])).toBeNull();
	expect(
		joinStatusBoard([
			{ text: "CI build 42%", priority: 20 },
			{ text: "Tests 3/5", priority: 20 },
			{ text: "bash: npm test", priority: 10 },
			{ text: "Todos 1/5 complete", priority: 15 },
			{ text: "1 job: build", priority: 30 },
			{ text: "plan", priority: 40 },
		]),
	).toBe("bash: npm test · Todos 1/5 complete · CI build 42% · Tests 3/5 · +2 more");
	expect(joinStatusBoard([{ text: "same", priority: 1 }, { text: "same", priority: 2 }])).toBe("same");
});

test("reads progress from status bar text", () => {
	expect(parseProgress("CI build 42%")).toBeCloseTo(0.42);
	expect(parseProgress("3/5 tests passed")).toBeCloseTo(0.6);
	expect(parseProgress("no progress here")).toBeNull();
	expect(parseProgress("120%")).toBe(1);
});

test("reads todo snapshots from tool results and branch entries", () => {
	const phases = [
		{
			name: "Tasks",
			tasks: [
				{ content: "one", status: "completed" },
				{ content: "two", status: "pending" },
			],
		},
	];
	expect(todoPhasesFromDetails({ op: "done", phases })).toEqual(phases);
	expect(todoPhasesFromDetails({ op: "view", phases })).toBeNull();
	expect(
		todoPhasesFromEntry({
			type: "message",
			message: { role: "toolResult", toolName: "todo", isError: false, details: { op: "done", phases } },
		}),
	).toEqual(phases);
	expect(todoPhasesFromEntry({ type: "custom", customType: "user_todo_edit", data: { phases } })).toEqual(phases);
});

test("summarizes todo completion and blocked work", () => {
	const summary = summarizeTodos([
		{
			name: "Tasks",
			tasks: [
				{ content: "read docs", status: "completed" },
				{ content: "build extension", status: "in_progress" },
				{ content: "write tests", status: "pending" },
				{ content: "deploy", status: "blocked" },
				{ content: "cleanup", status: "abandoned" },
			],
		},
	]);
	expect(summary).not.toBeNull();
	expect(summary!.total).toBe(5);
	expect(summary!.completed).toBe(1);
	expect(summary!.inProgress).toBe(1);
	expect(summary!.blocked).toBe(1);
	expect(summary!.progress).toBeCloseTo(0.2);
	expect(summary!.active).toBe("build extension");
	expect(summary!.blockedTask).toBe("deploy");
	expect(todoProgressLine(summary)).toBe("1/5 todos complete · 1 blocked · build extension");
	expect(todoProgressLine(null)).toBeNull();
});
