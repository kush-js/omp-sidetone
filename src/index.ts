import { hostname } from "node:os";
import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { loadConfig, normalizeWebhookUrl, saveConfig, webhookSummary, type SidetoneConfig } from "./config";
import {
	COLORS,
	describeToolCall,
	formatDuration,
	lastAssistantPreview,
	lastLine,
	lastTextTail,
	messageText,
	oneLine,
	parseProgress,
	questionText,
	summarizeTodos,
	textFromContent,
	todoPhasesFromDetails,
	todoPhasesFromEntry,
	todoProgressLine,
	joinStatusBoard,
	type StatusItem,
	type TodoSummary,
} from "./format";
import { ActivityController, SidetoneClient, type ActivityState, type ActivitySymbol } from "./sidetone";
import { asObject } from "./value";

type Phase = "idle" | "working" | "blocked" | "question" | "error";

interface MutableUI {
	setStatus?: (key: string, text: string | undefined) => void;
	setWorkingMessage?: (message?: string) => void;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function logWarning(pi: ExtensionAPI, message: string, error?: unknown): void {
	try {
		pi.logger.warn(message, error === undefined ? undefined : { error: errorMessage(error) });
	} catch {
		// Logging must never take down the session.
	}
}

function symbolForTool(toolName: string): ActivitySymbol {
	if (toolName === "bash" || toolName === "eval") return "terminal";
	if (toolName === "task") return "build";
	return "code";
}

function sessionIdOf(ctx: ExtensionContext): string {
	try {
		return ctx.sessionManager.getSessionId();
	} catch {
		return "session";
	}
}

function sessionNameOf(ctx: ExtensionContext): string | null {
	try {
		const name = ctx.sessionManager.getSessionName();
		return typeof name === "string" && name.trim() ? name : null;
	} catch {
		return null;
	}
}

function modelLabel(ctx: ExtensionContext): string {
	const model = ctx.model;
	return model && typeof model.id === "string" ? model.id : "unknown model";
}

function projectName(ctx: ExtensionContext): string {
	return basename(ctx.cwd) || "omp";
}

class Monitor {
	readonly #pi: ExtensionAPI;
	readonly #ctx: ExtensionContext;
	#cfg: SidetoneConfig;
	readonly #sessionId: string;
	readonly #project: string;
	readonly #client: SidetoneClient | undefined;
	readonly #activity: ActivityController | undefined;
	readonly #warn: (message: string) => void;

	#disposed = false;
	#configError: unknown;
	#tickTimer: Timer | undefined;
	#restoreUI: (() => void) | undefined;

	#phase: Phase = "idle";
	#headline = "Ready";
	#phaseStartedAt = Date.now();
	#action: string | null = null;
	#blocker: string | null = null;
	#activeTool: { name: string; id: string } | null = null;
	#turnIndex = 0;
	#toolsThisTurn = 0;
	#turnHadError = false;
	#completedTurn = false;
	#agentStartedAt: number | null = null;
	#todos: TodoSummary | null = null;
	#lastTodoRefresh = 0;

	#externalStatuses = new Map<string, string>();
	#externalProgress: number | null = null;
	#workingMessage: string | null = null;
	#jobText: string | null = null;
	#jobProgress: number | null = null;
	#toolProgress: number | null = null;
	#modeText: string | null = null;
	#contextText: string | null = null;

	#lastStreamSync = 0;
	#lastStreamText = "";
	#lastToolUpdateAt = 0;
	#lastMcpSync = 0;
	#lastNotificationAt = 0;
	#lastToolErrorNotificationAt = 0;
	#notificationFailureLogged = false;

	constructor(
		pi: ExtensionAPI,
		ctx: ExtensionContext,
		cfg: SidetoneConfig,
		warn: (message: string) => void,
	) {
		this.#pi = pi;
		this.#ctx = ctx;
		this.#cfg = cfg;
		this.#warn = warn;
		this.#sessionId = sessionIdOf(ctx);
		this.#project = projectName(ctx);

		if (cfg.webhookUrl && !cfg.disabled) {
			try {
				const client = new SidetoneClient(normalizeWebhookUrl(cfg.webhookUrl));
				this.#client = client;
				this.#activity = new ActivityController(client, {
					key: oneLine(`omp-${this.#sessionId}`, 100),
					minUpdateIntervalMs: cfg.minUpdateIntervalMs,
					schedule: (callback, delayMs) => {
						const timer = ctx.setTimeout(() => {
							try {
								callback();
							} catch (error) {
								logWarning(pi, "Sidetone activity timer failed", error);
							}
						}, delayMs);
						return { cancel: () => ctx.clearTimer(timer) };
					},
					log: (message, error) => logWarning(pi, message, error),
				});
			} catch (error) {
				this.#configError = error;
			}
		}
	}

	get active(): boolean {
		return !this.#disposed && this.#activity !== undefined;
	}

	get activityId(): string | undefined {
		return this.#activity?.activityId;
	}

	get stateLabel(): string {
		return this.#buildState().status;
	}

	get stateDetail(): string | null {
		return this.#buildState().detail ?? null;
	}

	start(): void {
		if (this.#disposed || this.#cfg.disabled) return;
		if (!this.#client || !this.#activity) {
			const reason = this.#configError
				? `Sidetone: ${errorMessage(this.#configError)}`
				: "Sidetone: set SIDETONE_WEBHOOK_URL or run /sidetone webhook <url> to monitor this session.";
			this.#warn(reason);
			return;
		}

		this.#installStatusMirror();
		this.#refreshTodos();
		this.#syncAmbient();
		this.#enterPhase("idle", "Ready");
		this.#action = sessionNameOf(this.#ctx) ?? this.#project;
		this.#sync();
		this.#tickTimer = this.#ctx.setInterval(() => {
			try {
				this.#syncAmbient();
			} catch (error) {
				logWarning(this.#pi, "Sidetone ambient sync failed", error);
			}
		}, 5000);
		if (this.#cfg.notify === "all") {
			this.#notify("session-start", `Session started in ${this.#project}`, "omp session started", "all");
		}
	}

	async dispose(reason: string): Promise<void> {
		if (this.#disposed) return;
		this.#disposed = true;
		if (this.#tickTimer) {
			this.#ctx.clearTimer(this.#tickTimer);
			this.#tickTimer = undefined;
		}
		this.#restoreUI?.();
		this.#restoreUI = undefined;
		const activity = this.#activity;
		if (!activity) return;
		const state = this.#buildState();
		const final: Partial<ActivityState> = {
			title: state.title,
			status: oneLine(reason, 60),
			detail: state.detail,
			progress: null,
			symbol: this.#turnHadError ? "warning" : "success",
			accentColor: this.#turnHadError ? COLORS.warning : COLORS.idle,
			style: "standard",
		};
		await activity.end(final, 1400);
	}

	onInput(event: { text?: unknown; source?: unknown }): void {
		if (event.source === "extension") return;
		const reopen = this.#completedTurn && this.#cfg.reopenOnPrompt;
		this.#completedTurn = false;
		this.#turnHadError = false;
		this.#agentStartedAt = null;
		this.#enterPhase("working", "Prompt received");
		this.#action = this.#safe() ? null : oneLine(event.text, 240) || null;
		if (reopen) {
			const state = this.#buildState();
			void this.#activity?.restart(state).catch(error => {
				logWarning(this.#pi, "Sidetone could not reopen the Live Activity", error);
			});
		} else {
			this.#sync();
		}
	}

	onAgentStart(): void {
		this.#turnHadError = false;
		this.#agentStartedAt = Date.now();
		this.#toolsThisTurn = 0;
		this.#enterPhase("working", "Thinking");
		this.#action = oneLine(modelLabel(this.#ctx), 240) || null;
		this.#sync();
	}

	onTurnStart(turnIndex: number): void {
		this.#turnIndex = Math.max(1, turnIndex + 1);
		this.#toolsThisTurn = 0;
		this.#turnHadError = false;
		this.#enterPhase("working", "Thinking");
		this.#action = `Turn ${this.#turnIndex}`;
		this.#sync();
	}

	onToolStart(event: { toolName?: unknown; args?: unknown; toolCallId?: unknown; intent?: unknown }): void {
		const toolName = typeof event.toolName === "string" ? event.toolName : "tool";
		const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : "";
		this.#activeTool = { name: toolName, id: toolCallId };
		this.#toolProgress = null;
		this.#toolsThisTurn++;

		if (toolName === "ask" || toolName === "ask_user" || toolName === "question") {
			const question = this.#safe() ? "" : questionText(event.args);
			this.#enterPhase("question", "Waiting for answer");
			this.#blocker = question || "The agent is waiting for your answer";
			this.#action = question || null;
			this.#notify(
				`question-${toolCallId}`,
				`omp is waiting for an answer in ${this.#project}${question ? `\n${question}` : ""}`,
				"omp: waiting for your answer",
				"important",
			);
			this.#sync();
			return;
		}

		const copy = describeToolCall(toolName, event.args, this.#safe());
		const intent = typeof event.intent === "string" ? oneLine(event.intent, 240) : "";
		this.#enterPhase("working", "Working");
		this.#action = copy.detail ? `${copy.status}: ${copy.detail}` : intent || copy.status;
		this.#sync();
	}

	onToolUpdate(event: { toolName?: unknown; toolCallId?: unknown; partialResult?: unknown }): void {
		if (!this.#activeTool || this.#activeTool.id !== event.toolCallId) return;
		const now = Date.now();
		if (now - this.#lastToolUpdateAt < 1000) return;
		const partial = asObject(event.partialResult);
		const text =
			typeof event.partialResult === "string"
				? event.partialResult
				: textFromContent(partial?.content) || (typeof partial?.output === "string" ? partial.output : "");
		const tail = lastLine(text, 240);
		if (!tail) return;
		this.#lastToolUpdateAt = now;
		const progress = parseProgress(tail);
		if (progress !== null) this.#toolProgress = progress;
		this.#action = this.#safe() ? null : `${this.#activeTool.name}: ${tail}`;
		this.#sync();
	}

	onToolResult(event: {
		toolName?: unknown;
		toolCallId?: unknown;
		content?: unknown;
		details?: unknown;
		isError?: unknown;
	}): void {
		const toolName = typeof event.toolName === "string" ? event.toolName : "tool";
		const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : "";
		this.#activeTool = null;
		this.#toolProgress = null;

		if (toolName === "todo" && event.isError !== true) {
			const phases = todoPhasesFromDetails(event.details);
			if (phases) this.#applyTodos(phases);
		}

		if (event.isError === true) {
			this.#turnHadError = true;
			const error = this.#safe() ? "" : oneLine(textFromContent(event.content), 240);
			this.#enterPhase("error", "Tool failed");
			this.#action = error ? `${toolName}: ${error}` : toolName;
			if (Date.now() - this.#lastToolErrorNotificationAt >= 8000) {
				this.#lastToolErrorNotificationAt = Date.now();
				this.#notify(
					`tool-error-${toolCallId}`,
					`Tool ${toolName} failed in ${this.#project}${error ? `\n${error}` : ""}`,
					`omp: ${toolName} failed`,
					"important",
				);
			}
			this.#sync();
			return;
		}

		this.#enterPhase("working", "Thinking");
		this.#action = `${toolName} finished`;
		this.#sync();
	}

	onUserCommand(command: unknown, label: string): void {
		this.#enterPhase("working", label);
		this.#action = this.#safe() ? null : oneLine(command, 240) || null;
		this.#sync();
	}

	onSubagentSpawn(event: unknown): void {
		const value = asObject(event);
		const agent = typeof value?.agent === "string" ? value.agent : "subagent";
		const patterns = value?.patterns;
		const model =
			Array.isArray(patterns) && typeof patterns[0] === "string"
				? patterns[0]
				: typeof value?.model === "string"
					? value.model
					: "";
		this.#enterPhase("working", "Delegating");
		this.#action = this.#safe() ? null : oneLine(`${agent}${model ? ` · ${model}` : ""}`, 240);
		this.#sync();
	}

	onRetryFallback(event: unknown, succeeded: boolean): void {
		const value = asObject(event);
		const from = typeof value?.from === "string" ? value.from : "";
		const to = typeof value?.to === "string" ? value.to : typeof value?.model === "string" ? value.model : "";
		const reason = this.#safe() ? "" : oneLine(value?.reason, 240);
		this.#enterPhase("working", succeeded ? "Fallback succeeded" : "Falling back");
		this.#action = oneLine([from, to].filter(Boolean).join(" → "), 240) || null;
		if (!succeeded) {
			this.#notify(
				`fallback-${from}-${to}-${Date.now()}`,
				`Model fallback in ${this.#project}${from || to ? `: ${from || "?"} → ${to || "?"}` : ""}${reason ? `\n${reason}` : ""}`,
				"omp: model fallback",
				"important",
			);
		}
		this.#sync();
	}

	onGoalUpdated(event: unknown): void {
		const value = asObject(event);
		const status = typeof value?.status === "string" ? value.status : "";
		this.#readModes();
		if (status) this.#action = `Goal ${status}`;
		this.#sync();
	}

	onRuleTriggered(event: unknown): void {
		const value = asObject(event);
		const rule =
			typeof value?.rule === "string"
				? value.rule
				: typeof value?.ruleId === "string"
					? value.ruleId
					: typeof value?.id === "string"
						? value.id
						: "";
		this.#enterPhase("working", "Rule triggered");
		this.#action = this.#safe() ? null : rule || "A TTSR rule matched this turn";
		this.#sync();
	}

	onMcpNotification(event: unknown): void {
		if (this.#phase === "blocked" || this.#phase === "question" || this.#phase === "error") return;
		const value = asObject(event);
		const server = typeof value?.server === "string" ? value.server : "mcp";
		const method = typeof value?.method === "string" ? value.method : "notification";
		const now = Date.now();
		if (now - this.#lastMcpSync < 2000) return;
		this.#lastMcpSync = now;
		this.#action = `MCP ${server}: ${method}`;
		this.#sync();
	}

	onMessageUpdate(message: unknown): void {
		if (this.#activeTool) return;
		if (this.#phase === "question" || this.#phase === "blocked") return;
		const now = Date.now();
		if (now - this.#lastStreamSync < 800) return;
		const tail = lastTextTail(message, 240);
		if (!tail || tail === this.#lastStreamText) return;
		this.#lastStreamSync = now;
		this.#lastStreamText = tail;
		this.#enterPhase("working", "Writing response");
		this.#action = this.#safe() ? null : tail;
		this.#sync();
	}

	onMessageEnd(message: unknown): void {
		const value = asObject(message);
		if (value?.role !== "assistant") return;
		const text = messageText(message).trim();
		if (text) {
			this.#lastStreamText = lastLine(text, 240);
			if (!this.#safe()) this.#action = this.#lastStreamText;
			if (this.#phase === "error") this.#enterPhase("working", "Writing response");
		}
		this.#sync();
	}

	onAgentEnd(event: { messages?: unknown; willContinue?: unknown }): void {
		if (event.willContinue === true) {
			this.#enterPhase("working", "Continuing");
			this.#action = "Scheduled continuation";
			this.#sync();
			return;
		}

		const preview = lastAssistantPreview(event.messages, this.#safe());
		const duration = this.#agentStartedAt ? Date.now() - this.#agentStartedAt : 0;
		this.#enterPhase("idle", "Idle");
		this.#action = preview ?? "Turn complete";
		const lines = [
			this.#turnHadError
				? `Turn ${this.#turnIndex || 1} finished with errors in ${this.#project}`
				: `Turn ${this.#turnIndex || 1} finished in ${this.#project}`,
		];
		const meta = [duration > 0 ? formatDuration(duration) : "", this.#toolsThisTurn ? `${this.#toolsThisTurn} tools` : ""]
			.filter(Boolean)
			.join(" · ");
		if (meta) lines.push(meta);
		if (preview) lines.push(preview);
		this.#notify(
			`turn-${this.#turnIndex || 1}`,
			lines.join("\n"),
			preview ? oneLine(preview, 160) : "omp finished a turn",
			"important",
		);
		this.#completedTurn = true;
		this.#agentStartedAt = null;
		this.#sync();
	}

	onRetryStart(event: { attempt?: unknown; maxAttempts?: unknown; delayMs?: unknown; errorMessage?: unknown }): void {
		const attempt = typeof event.attempt === "number" ? event.attempt : 1;
		const maxAttempts = typeof event.maxAttempts === "number" ? event.maxAttempts : attempt;
		const delay = typeof event.delayMs === "number" ? ` in ${Math.max(1, Math.round(event.delayMs / 1000))}s` : "";
		const error = this.#safe() ? "" : oneLine(event.errorMessage, 240);
		this.#enterPhase("working", `Retrying ${attempt}/${maxAttempts}`);
		this.#action = error ? `${error}${delay}` : `Retrying${delay}`;
		if (attempt === 1) {
			this.#notify(
				`retry-${attempt}-${Math.floor(Date.now() / 1000)}`,
				`Request failed in ${this.#project}; retrying${delay}${error ? `\n${error}` : ""}`,
				"omp: retrying request",
				"important",
			);
		}
		this.#sync();
	}

	onRetryEnd(event: { success?: unknown; attempt?: unknown; finalError?: unknown }): void {
		if (event.success === true) {
			const attempt = typeof event.attempt === "number" ? event.attempt : 1;
			this.#enterPhase("working", "Recovered");
			this.#action = `Succeeded on attempt ${attempt}`;
			this.#notify(
				`retry-recovered-${attempt}-${Date.now()}`,
				`Recovered in ${this.#project} on attempt ${attempt}.`,
				"omp: request recovered",
				"all",
			);
			this.#sync();
			return;
		}
		const error = this.#safe() ? "" : oneLine(event.finalError, 240);
		this.#enterPhase("error", "Retries exhausted");
		this.#action = error || "The request kept failing";
		this.#notify(
			`retry-exhausted-${Math.floor(Date.now() / 1000)}`,
			`Retries exhausted in ${this.#project}${error ? `\n${error}` : ""}`,
			"omp: retries exhausted",
			"important",
		);
		this.#sync();
	}

	onCompactionStart(event: { reason?: unknown; action?: unknown }): void {
		const reason = typeof event.reason === "string" ? event.reason : typeof event.action === "string" ? event.action : "";
		this.#enterPhase("working", "Compacting context");
		this.#action = reason ? `Reason: ${reason}` : null;
		this.#sync();
	}

	onCompactionEnd(event: {
		action?: unknown;
		aborted?: unknown;
		skipped?: unknown;
		errorMessage?: unknown;
	}): void {
		if (typeof event.errorMessage === "string" && event.errorMessage && event.aborted !== true) {
			this.#enterPhase("error", "Compaction failed");
			this.#action = this.#safe() ? null : oneLine(event.errorMessage, 240);
			this.#notify(
				`compaction-failed-${Math.floor(Date.now() / 1000)}`,
				`Context compaction failed in ${this.#project}${this.#safe() ? "" : `\n${oneLine(event.errorMessage, 400)}`}`,
				"omp: compaction failed",
				"important",
			);
			this.#sync();
			return;
		}
		this.#enterPhase("working", event.skipped === true ? "Compaction skipped" : "Context compacted");
		this.#action = null;
		this.#notify(
			`compacted-${typeof event.action === "string" ? event.action : "manual"}-${Date.now()}`,
			event.skipped === true
				? `Context compaction was skipped in ${this.#project}.`
				: `Context compacted in ${this.#project}.`,
			"omp: context compacted",
			"all",
		);
		this.#sync();
	}

	onSessionCompact(): void {
		this.#enterPhase("working", "Context compacted");
		this.#action = null;
		this.#sync();
	}

	onSessionClear(): void {
		this.#enterPhase("idle", "Context cleared");
		this.#action = null;
		this.#refreshTodos();
		this.#notify(`cleared-${Date.now()}`, `Context cleared in ${this.#project}.`, "omp: context cleared", "all");
		this.#sync();
	}

	onApprovalRequested(event: unknown): void {
		const value = asObject(event);
		const prompt = asObject(value?.prompt);
		const promptText =
			(typeof prompt?.compact === "string" && prompt.compact) ||
			(typeof prompt?.full === "string" && prompt.full) ||
			(typeof value?.reason === "string" && value.reason) ||
			"";
		const toolName = typeof value?.toolName === "string" ? value.toolName : "tool";
		const approvalId =
			typeof value?.approvalId === "string" ? value.approvalId : typeof value?.toolCallId === "string" ? value.toolCallId : "";
		this.#enterPhase("blocked", "Approval needed");
		this.#blocker = oneLine(`${toolName}${promptText ? `: ${promptText}` : ""}`, 240);
		this.#notify(
			`approval-${approvalId}`,
			`omp needs approval in ${this.#project}\n${this.#blocker}`,
			`omp: approve ${toolName}`,
			"important",
		);
		this.#sync();
	}

	onApprovalResolved(event: unknown): void {
		const value = asObject(event);
		const approved = value?.approved === true;
		const toolName = typeof value?.toolName === "string" ? value.toolName : "tool";
		this.#blocker = null;
		this.#enterPhase("working", approved ? "Approval granted" : "Approval denied");
		this.#action = approved ? `${toolName} approved` : `${toolName} denied`;
		this.#sync();
	}

	onCredentialDisabled(event: unknown): void {
		const value = asObject(event);
		const provider = typeof value?.provider === "string" ? value.provider : "provider";
		const cause = this.#safe() ? "" : oneLine(value?.disabledCause, 240);
		this.#enterPhase("error", "Credential disabled");
		this.#action = cause ? `${provider}: ${cause}` : provider;
		this.#notify(
			`credential-disabled-${provider}-${Date.now()}`,
			`A credential was disabled for ${provider} in ${this.#project}${cause ? `\n${cause}` : ""}`,
			`omp: ${provider} credential disabled`,
			"important",
		);
		this.#sync();
	}

	onTodoReminder(): void {
		this.#refreshTodos();
		if (this.#todos?.total) {
			this.#notify(
				`todo-reminder-${this.#todos.completed}-${this.#todos.total}-${Date.now()}`,
				`${this.#todos.completed}/${this.#todos.total} todos complete in ${this.#project}.`,
				"omp: todos still open",
				"all",
			);
		}
		this.#sync();
	}

	onPlanReviewRequested(event: unknown): void {
		const value = asObject(event);
		const title = typeof value?.title === "string" ? value.title : "Plan review";
		this.#enterPhase("question", "Plan review");
		this.#blocker = this.#safe() ? "Plan review awaiting a choice" : title;
		const reviewId = typeof value?.reviewId === "string" ? value.reviewId : String(Date.now());
		this.#notify(
			`plan-review-${reviewId}`,
			`omp is waiting for a plan review in ${this.#project}\n${this.#safe() ? "Open the session to choose." : title}`,
			"omp: plan review",
			"important",
		);
		this.#sync();
	}

	onPlanReviewResolved(): void {
		this.#blocker = null;
		this.#enterPhase("working", "Plan review answered");
		this.#action = null;
		this.#sync();
	}

	onModeChanged(): void {
		this.#readModes();
		this.#sync();
	}

	#safe(): boolean {
		return this.#cfg.detail === "safe";
	}

	#title(): string {
		return oneLine(`${this.#cfg.title} · ${this.#project}`, 80);
	}

	#enterPhase(phase: Phase, headline: string): void {
		if (this.#phase !== phase || this.#headline !== headline) this.#phaseStartedAt = Date.now();
		this.#phase = phase;
		this.#headline = headline;
	}

	#sync(): void {
		if (this.#disposed || !this.#activity) return;
		this.#activity.set(this.#buildState());
	}

	#buildState(): ActivityState {
		const blockedByTodos = this.#phase === "idle" && (this.#todos?.blocked ?? 0) > 0;
		const phase: Phase = blockedByTodos ? "blocked" : this.#phase;
		const headline = blockedByTodos ? "Blocked" : this.#headline;
		const statusParts = [headline];
		if (phase === "working" || phase === "blocked" || phase === "question") {
			const elapsed = Date.now() - this.#phaseStartedAt;
			if (elapsed >= 10_000) statusParts.push(formatDuration(elapsed));
		}
		if (this.#todos?.total) statusParts.push(`${this.#todos.completed}/${this.#todos.total} done`);
		const status = oneLine(statusParts.join(" · "), 60);

		const items: StatusItem[] = [];
		if (phase === "blocked" || phase === "question") {
			items.push({
				text: blockedByTodos
					? this.#todos?.blockedTask ?? "Todos are blocked"
					: this.#blocker ?? this.#action ?? "Waiting for attention",
				priority: 0,
			});
		} else if (this.#action) {
			items.push({ text: this.#action, priority: 10 });
		}
		const todoLine = todoProgressLine(this.#todos);
		if (todoLine) items.push({ text: todoLine, priority: 15 });
		for (const status of this.#externalStatuses.values()) {
			items.push({ text: status, priority: 20 });
		}
		if (this.#workingMessage && this.#workingMessage !== this.#action) {
			items.push({ text: this.#workingMessage, priority: 25 });
		}
		if (this.#jobText) items.push({ text: this.#jobText, priority: 30 });
		if (this.#modeText) items.push({ text: this.#modeText, priority: 40 });
		if (this.#contextText) items.push({ text: this.#contextText, priority: 50 });
		const detail = joinStatusBoard(items);

		const progress =
			this.#externalProgress ??
			parseProgress(this.#workingMessage ?? "") ??
			this.#toolProgress ??
			this.#jobProgress ??
			this.#todos?.progress ??
			null;
		const visual = this.#visuals(phase);
		return {
			title: this.#title(),
			status,
			detail,
			progress,
			symbol: visual.symbol,
			accentColor: visual.accentColor,
			style: "standard",
		};
	}

	#visuals(phase: Phase): { symbol: ActivitySymbol; accentColor: string } {
		if (phase === "error") return { symbol: "warning", accentColor: COLORS.error };
		if (phase === "blocked") return { symbol: "warning", accentColor: COLORS.warning };
		if (phase === "question") return { symbol: "warning", accentColor: COLORS.question };
		if (phase === "idle") {
			const complete = this.#todos?.total ? this.#todos.completed === this.#todos.total : false;
			if (this.#turnHadError) return { symbol: "warning", accentColor: COLORS.warning };
			return { symbol: complete ? "success" : "terminal", accentColor: COLORS.idle };
		}
		if (this.#headline.startsWith("Compacting")) return { symbol: "build", accentColor: COLORS.working };
		return {
			symbol: this.#activeTool ? symbolForTool(this.#activeTool.name) : "code",
			accentColor: COLORS.working,
		};
	}

	#notify(kind: string, body: string, summary: string, level: "important" | "all"): void {
		const client = this.#client;
		if (!client || this.#cfg.disabled) return;
		if (this.#cfg.notify === "off") return;
		if (level === "all" && this.#cfg.notify !== "all") return;
		const now = Date.now();
		if (level === "all" && now - this.#lastNotificationAt < 1000) return;
		this.#lastNotificationAt = now;
		const text = body.trim();
		if (!text) return;
		void client
			.notify(
				{
					title: oneLine(this.#cfg.title, 80),
					body: text.slice(0, 4000),
					summary: oneLine(summary, 500),
					project: oneLine(this.#cfg.project, 80),
					bodyFormat: "text",
				},
				oneLine(`omp-${this.#sessionId}-${kind}`, 200),
			)
			.then(response => {
				if (response.status >= 200 && response.status < 300) return;
				if (!this.#notificationFailureLogged) {
					this.#notificationFailureLogged = true;
					logWarning(this.#pi, `Sidetone notification failed (${response.status})`);
				}
			})
			.catch(error => {
				if (!this.#notificationFailureLogged) {
					this.#notificationFailureLogged = true;
					logWarning(this.#pi, "Sidetone notification failed", error);
				}
			});
	}

	#installStatusMirror(): void {
		// The host gives every extension this same UI object. Wrapping setStatus
		// is how status-bar text from other extensions (CI, review, etc.) reaches
		// the Live Activity; there is no read API for the status line.
		const ui = this.#ctx.ui as unknown as MutableUI;
		const restores: (() => void)[] = [];

		const originalStatus = ui.setStatus;
		if (typeof originalStatus === "function") {
			const patchedStatus = (key: string, text: string | undefined): void => {
				this.#recordExternalStatus(key, text);
				originalStatus.call(ui, key, text);
			};
			try {
				ui.setStatus = patchedStatus;
				restores.push(() => {
					if (ui.setStatus === patchedStatus) ui.setStatus = originalStatus;
				});
			} catch (error) {
				logWarning(this.#pi, "Sidetone could not observe extension statuses", error);
			}
		}

		const originalWorking = ui.setWorkingMessage;
		if (typeof originalWorking === "function") {
			const patchedWorking = (message?: string): void => {
				this.#workingMessage = oneLine(message, 120) || null;
				this.#sync();
				originalWorking.call(ui, message);
			};
			try {
				ui.setWorkingMessage = patchedWorking;
				restores.push(() => {
					if (ui.setWorkingMessage === patchedWorking) ui.setWorkingMessage = originalWorking;
				});
			} catch (error) {
				logWarning(this.#pi, "Sidetone could not observe the working message", error);
			}
		}

		if (restores.length > 0) {
			this.#restoreUI = () => {
				for (const restore of restores) restore();
			};
		}
	}

	#recordExternalStatus(key: string, text: string | undefined): void {
		if (!key || key.startsWith("sidetone")) return;
		const clean = oneLine(String(text ?? "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, ""), 160);
		if (clean) this.#externalStatuses.set(key, clean);
		else this.#externalStatuses.delete(key);
		this.#externalProgress = parseProgress([...this.#externalStatuses.values()].join(" · "));
		this.#sync();
	}

	#syncAmbient(): void {
		if (this.#disposed) return;
		this.#readJobs();
		this.#readModes();
		this.#readContext();
		if (Date.now() - this.#lastTodoRefresh >= 10_000) this.#refreshTodos();
		this.#sync();
	}

	#readJobs(): void {
		try {
			const running = this.#ctx.getAsyncJobSnapshot()?.running ?? [];
			if (running.length === 0) {
				this.#jobText = null;
				this.#jobProgress = null;
				return;
			}
			const first = asObject(running[0]);
			const label = typeof first?.label === "string" ? first.label : typeof first?.type === "string" ? first.type : "";
			const percent = typeof first?.completionPercent === "number" ? first.completionPercent : null;
			const noun = running.length === 1 ? "job" : "jobs";
			this.#jobText = oneLine(`${running.length} ${noun}${label ? `: ${label}` : ""}${percent !== null ? ` ${Math.round(percent)}%` : ""}`, 160);
			this.#jobProgress = percent !== null ? Math.min(100, Math.max(0, percent)) / 100 : null;
		} catch {
			this.#jobText = null;
			this.#jobProgress = null;
		}
	}

	#readModes(): void {
		try {
			const context = asObject(this.#ctx);
			const sessionModes = asObject(context?.sessionModes);
			const getState = sessionModes?.getState;
			const state = typeof getState === "function" ? asObject(getState.call(sessionModes)) : undefined;
			if (!state) {
				this.#modeText = null;
				return;
			}
			const labels: string[] = [];
			for (const key of ["plan", "vibe", "goal", "loop"]) {
				const value = state[key];
				const mode = asObject(value);
				const status = typeof value === "string" ? value : typeof mode?.status === "string" ? mode.status : undefined;
				if (status !== "active" && status !== "paused") continue;
				labels.push(status === "paused" ? `${key} paused` : key);
			}
			this.#modeText = labels.length > 0 ? labels.join(" · ") : null;
		} catch {
			this.#modeText = null;
		}
	}

	#readContext(): void {
		try {
			const usage = asObject(this.#ctx.getContextUsage());
			if (!usage) {
				this.#contextText = null;
				return;
			}
			const tokens = typeof usage.tokens === "number" ? usage.tokens : 0;
			const window = typeof usage.contextWindow === "number" ? usage.contextWindow : 0;
			let fraction =
				typeof usage.percent === "number"
					? usage.percent > 1
						? usage.percent / 100
						: usage.percent
					: window > 0
						? tokens / window
						: 0;
			if (fraction >= 0.75) this.#contextText = `context ${Math.round(fraction * 100)}%`;
			else this.#contextText = null;
		} catch {
			this.#contextText = null;
		}
	}

	#refreshTodos(): void {
		this.#lastTodoRefresh = Date.now();
		try {
			const branch = this.#ctx.sessionManager.getBranch();
			let phases: unknown[] | null = null;
			for (let index = branch.length - 1; index >= 0; index--) {
				phases = todoPhasesFromEntry(branch[index]);
				if (phases) break;
			}
			this.#todos = summarizeTodos(phases);
		} catch {
			// Keep the last known todo summary.
		}
	}

	#applyTodos(phases: unknown): void {
		this.#todos = summarizeTodos(phases);
		this.#lastTodoRefresh = Date.now();
		this.#sync();
	}
}

export default function sidetoneExtension(pi: ExtensionAPI): void {
	let monitor: Monitor | undefined;
	let paused = false;
	let warnedMissing = false;

	const startMonitor = (ctx: ExtensionContext): void => {
		if (paused || ctx.agent.kind !== "main") return;
		const cfg = loadConfig();
		const warn = (message: string): void => {
			if (warnedMissing) return;
			warnedMissing = true;
			if (ctx.hasUI) ctx.ui.notify(message, "warning");
		};
		monitor = new Monitor(pi, ctx, cfg, warn);
		monitor.start();
	};

	const rotate = async (ctx: ExtensionContext, reason: string): Promise<void> => {
		const previous = monitor;
		monitor = undefined;
		await previous?.dispose(reason);
		startMonitor(ctx);
	};

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent.kind !== "main" || paused) return;
		const previous = monitor;
		monitor = undefined;
		await previous?.dispose("Reconnecting");
		startMonitor(ctx);
	});
	pi.on("session_switch", async (_event, ctx) => {
		await rotate(ctx, "Session switched");
	});
	pi.on("session_branch", async (_event, ctx) => {
		await rotate(ctx, "Session branched");
	});
	pi.on("session_tree", async (_event, ctx) => {
		await rotate(ctx, "Session changed");
	});
	pi.on("session_shutdown", async () => {
		const current = monitor;
		monitor = undefined;
		await current?.dispose("Session closed");
	});
	pi.on("session_clear", () => monitor?.onSessionClear());
	pi.on("session_compact", () => monitor?.onSessionCompact());

	pi.on("input", event => monitor?.onInput(event));
	pi.on("agent_start", () => monitor?.onAgentStart());
	pi.on("turn_start", event => monitor?.onTurnStart(event.turnIndex));
	pi.on("tool_execution_start", event => monitor?.onToolStart(event));
	pi.on("tool_execution_update", event => monitor?.onToolUpdate(event));
	pi.on("tool_result", event => monitor?.onToolResult(event));
	pi.on("before_subagent_spawn", event => monitor?.onSubagentSpawn(event));
	pi.on("user_bash", event => monitor?.onUserCommand(event.command, "Running command"));
	pi.on("user_python", event => monitor?.onUserCommand(event.code, "Running Python"));
	pi.on("message_update", event => monitor?.onMessageUpdate(event.message));
	pi.on("message_end", event => monitor?.onMessageEnd(event.message));
	pi.on("agent_end", event => monitor?.onAgentEnd(event));
	pi.on("auto_retry_start", event => monitor?.onRetryStart(event));
	pi.on("auto_retry_end", event => monitor?.onRetryEnd(event));
	pi.on("auto_compaction_start", event => monitor?.onCompactionStart(event));
	pi.on("auto_compaction_end", event => monitor?.onCompactionEnd(event));
	pi.on("tool_approval_requested", event => monitor?.onApprovalRequested(event));
	pi.on("tool_approval_resolved", event => monitor?.onApprovalResolved(event));
	pi.on("retry_fallback_applied", event => monitor?.onRetryFallback(event, false));
	pi.on("retry_fallback_succeeded", event => monitor?.onRetryFallback(event, true));
	pi.on("credential_disabled", event => monitor?.onCredentialDisabled(event));
	pi.on("todo_reminder", () => monitor?.onTodoReminder());
	pi.on("plan_review_requested", event => monitor?.onPlanReviewRequested(event));
	pi.on("plan_review_resolved", () => monitor?.onPlanReviewResolved());
	pi.on("mode_changed", () => monitor?.onModeChanged());
	pi.on("goal_updated", event => monitor?.onGoalUpdated(event));
	pi.on("ttsr_triggered", event => monitor?.onRuleTriggered(event));
	pi.on("mcp_notification", event => monitor?.onMcpNotification(event));

	pi.registerCommand("sidetone", {
		description: "Sidetone iPhone notifications and Live Activity monitoring",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const [action = "status", ...rest] = parts;
			switch (action) {
				case "status": {
					const cfg = loadConfig();
					const lines = [
						`Webhook: ${webhookSummary(cfg.webhookUrl)}`,
						`Notifications: ${cfg.notify} · Detail: ${cfg.detail}`,
						`Monitor: ${monitor?.active ? "active" : paused ? "paused" : cfg.disabled ? "disabled" : "idle"}`,
					];
					if (monitor?.activityId) lines.push(`Live Activity: ${monitor.activityId}`);
					if (monitor?.active) {
						lines.push(`State: ${monitor.stateLabel}`);
						if (monitor.stateDetail) lines.push(`Detail: ${monitor.stateDetail}`);
					}
					ctx.ui.notify(lines.join("\n"), "info");
					return;
				}
				case "test": {
					const cfg = loadConfig();
					if (!cfg.webhookUrl) {
						ctx.ui.notify("Sidetone has no webhook URL configured.", "warning");
						return;
					}
					try {
						const client = new SidetoneClient(normalizeWebhookUrl(cfg.webhookUrl));
						const response = await client.notify(
							{
								title: cfg.title,
								body: `Sidetone test from omp on ${hostname()}.`,
								summary: "omp test notification",
								project: cfg.project,
							},
							`omp-test-${Date.now()}`,
						);
						const ok = response.status >= 200 && response.status < 300;
						ctx.ui.notify(
							ok ? "Sidetone accepted the test notification." : `Sidetone returned ${response.status}.`,
							ok ? "info" : "warning",
						);
					} catch (error) {
						ctx.ui.notify(`Sidetone test failed: ${errorMessage(error)}`, "error");
					}
					return;
				}
				case "webhook": {
					const value = rest.join(" ").trim();
					if (!value) {
						ctx.ui.notify("Usage: /sidetone webhook https://sidetone.page/hooks/whk_…", "info");
						return;
					}
					try {
						const webhookUrl = normalizeWebhookUrl(value);
						saveConfig({ webhookUrl });
						await rotate(ctx, "Configuration changed");
						ctx.ui.notify("Sidetone webhook saved.", "info");
					} catch (error) {
						ctx.ui.notify(`Sidetone webhook rejected: ${errorMessage(error)}`, "error");
					}
					return;
				}
				case "notify": {
					const mode = rest[0];
					if (mode !== "important" && mode !== "all" && mode !== "off") {
						ctx.ui.notify("Usage: /sidetone notify important|all|off", "info");
						return;
					}
					saveConfig({ notify: mode });
					await rotate(ctx, "Configuration changed");
					ctx.ui.notify(`Sidetone notifications: ${mode}.`, "info");
					return;
				}
				case "detail": {
					const mode = rest[0];
					if (mode !== "full" && mode !== "safe") {
						ctx.ui.notify("Usage: /sidetone detail full|safe", "info");
						return;
					}
					saveConfig({ detail: mode });
					await rotate(ctx, "Configuration changed");
					ctx.ui.notify(`Sidetone detail: ${mode}.`, "info");
					return;
				}
				case "off": {
					paused = true;
					const current = monitor;
					monitor = undefined;
					await current?.dispose("Monitoring paused");
					ctx.ui.notify("Sidetone monitoring paused for this session.", "info");
					return;
				}
				case "on": {
					paused = false;
					if (!monitor) startMonitor(ctx);
					ctx.ui.notify("Sidetone monitoring resumed.", "info");
					return;
				}
				default:
					ctx.ui.notify(
						"Usage: /sidetone [status|test|on|off|webhook <url>|notify important|all|off|detail full|safe]",
						"info",
					);
			}
		},
	});
}
