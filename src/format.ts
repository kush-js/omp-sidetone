import { asObject } from "./value";

export const COLORS = {
	idle: "#5ED8B7",
	working: "#64D2FF",
	warning: "#FF9F0A",
	error: "#FF453A",
	question: "#BF5AF2",
} as const;

export interface TodoSummary {
	total: number;
	completed: number;
	pending: number;
	inProgress: number;
	blocked: number;
	abandoned: number;
	progress: number | null;
	active: string | null;
	blockedTask: string | null;
}

export function oneLine(value: unknown, max = 240): string {
	if (value === undefined || value === null) return "";
	const text = String(value).replace(/\s+/g, " ").trim();
	if (text.length <= max) return text;
	return `${text.slice(0, Math.max(0, max - 1))}…`;
}

export function lastLine(value: unknown, max = 240): string {
	if (value === undefined || value === null) return "";
	const lines = String(value)
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(Boolean);
	return oneLine(lines.at(-1) ?? "", max);
}

const TOOL_NAMES: Record<string, string> = {
	apply_patch: "Patch",
	ask: "Question",
	ask_user: "Question",
	ast_edit: "Refactor",
	ast_grep: "Code search",
	bash: "Bash",
	browser: "Browser",
	edit: "Edit",
	eval: "Eval",
	glob: "Find files",
	grep: "Search",
	lsp: "LSP",
	read: "Read",
	task: "Subagent",
	todo: "Todos",
	web_search: "Web search",
	write: "Write",
};

export function prettyToolName(value: string): string {
	const key = value.trim();
	if (!key) return "Tool";
	const mapped = TOOL_NAMES[key.toLowerCase()];
	if (mapped) return mapped;
	const base = key
		.replace(/^mcp__/i, "")
		.replace(/[_-]+/g, " ")
		.trim();
	if (!base) return "Tool";
	return base.charAt(0).toUpperCase() + base.slice(1);
}

export interface StatusItem {
	text: string;
	priority: number;
}

/** Pack up to `max` concurrent statuses into one detail line, highest priority first. */
export function joinStatusBoard(items: StatusItem[], max = 4): string | null {
	const ordered = items
		.map((item, index) => ({ ...item, index }))
		.filter(item => item.text.trim().length > 0)
		.sort((left, right) => left.priority - right.priority || left.index - right.index);
	const seen = new Set<string>();
	const unique: string[] = [];
	for (const item of ordered) {
		const text = oneLine(item.text, 80);
		if (!text || seen.has(text)) continue;
		seen.add(text);
		unique.push(text);
	}
	if (unique.length === 0) return null;
	const shown = unique.slice(0, Math.max(1, max));
	const more = unique.length - shown.length;
	if (more > 0) shown.push(`+${more} more`);
	return oneLine(shown.join(" · "), 240);
}

export function formatDuration(milliseconds: number): string {
	const seconds = Math.max(0, Math.floor(milliseconds / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h ${minutes % 60}m`;
}

export function textFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		const value = asObject(block);
		if (value?.type === "text" && typeof value.text === "string") parts.push(value.text);
	}
	return parts.join("\n");
}

export function messageText(message: unknown): string {
	const value = asObject(message);
	return value ? textFromContent(value.content) : "";
}

/** Tail of the last text block without joining every block on each stream token. */
export function lastTextTail(message: unknown, max = 240): string {
	const value = asObject(message);
	if (!value || !Array.isArray(value.content)) return "";
	for (let index = value.content.length - 1; index >= 0; index--) {
		const block = asObject(value.content[index]);
		if (block?.type === "text" && typeof block.text === "string") return lastLine(block.text, max);
	}
	return "";
}

export function lastAssistantPreview(messages: unknown, safe: boolean): string | null {
	if (safe || !Array.isArray(messages)) return null;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = asObject(messages[index]);
		if (message?.role !== "assistant") continue;
		const text = messageText(message).trim();
		if (text) return oneLine(text, 300);
	}
	return null;
}

function pathsFromArgs(input: Record<string, unknown>): string {
	const direct = input.path ?? input.file ?? input.filePath ?? input.destination ?? input.target;
	if (typeof direct === "string" && direct.trim()) return direct;
	const paths = input.paths;
	if (Array.isArray(paths)) {
		const values = paths.filter((path): path is string => typeof path === "string" && path.trim().length > 0);
		if (values.length > 0) return values.join(", ");
	}
	return "";
}

function taskDescription(input: Record<string, unknown>): string {
	const tasks = input.tasks;
	if (Array.isArray(tasks) && tasks.length > 0) {
		const first = asObject(tasks[0]);
		const label = typeof first?.task === "string" ? first.task : "";
		const agent = typeof first?.agent === "string" ? first.agent : "";
		const prefix = tasks.length === 1 ? "" : `${tasks.length} subagents: `;
		return oneLine(`${prefix}${agent ? `${agent} · ` : ""}${label}`, 200);
	}
	if (typeof input.task === "string") return oneLine(input.task, 200);
	return "";
}

export function questionText(args: unknown): string {
	const input = asObject(args);
	if (!input) return "";
	const questions = input.questions;
	if (Array.isArray(questions) && questions.length > 0) {
		const parsed = questions
			.map(question => {
				const value = asObject(question);
				if (!value) return "";
				if (typeof value.question === "string") return value.question;
				return typeof value.prompt === "string" ? value.prompt : "";
			})
			.filter(Boolean);
		if (parsed.length > 0) return oneLine(parsed.join(" / "), 240);
	}
	if (typeof input.question === "string") return oneLine(input.question, 240);
	if (typeof input.prompt === "string") return oneLine(input.prompt, 240);
	return "";
}

export function describeToolCall(
	toolName: string,
	args: unknown,
	safe: boolean,
): { status: string; detail: string | null } {
	const input = asObject(args) ?? {};
	const visible = (value: unknown, max = 240): string | null => (safe ? null : oneLine(value, max) || null);
	const path = pathsFromArgs(input);

	switch (toolName) {
		case "bash":
			return { status: "Bash", detail: visible(input.command) };
		case "read":
			return { status: "Read", detail: visible(path) };
		case "edit":
			return { status: "Edit", detail: visible(path) };
		case "apply_patch":
			return { status: "Patch", detail: visible(path) };
		case "write":
			return { status: "Write", detail: visible(path) };
		case "grep":
			return {
				status: "Search",
				detail: safe ? null : oneLine([input.pattern, input.path].filter(Boolean).join(" in "), 240) || null,
			};
		case "glob":
			return { status: "Find files", detail: visible(input.pattern) };
		case "ast_grep":
		case "ast_edit":
			return { status: "Refactor", detail: visible(input.pattern ?? input.query ?? path) };
		case "web_search":
			return { status: "Web search", detail: visible(input.query) };
		case "lsp":
			return {
				status: "LSP",
				detail: safe ? null : oneLine([input.action, path].filter(Boolean).join(" · "), 240) || null,
			};
		case "eval":
			return { status: "Eval", detail: visible(input.code ?? input.language) };
		case "task":
			return { status: "Subagent", detail: safe ? null : taskDescription(input) || null };
		case "todo":
			return { status: "Todos", detail: null };
		case "ask":
		case "ask_user":
		case "question":
			return { status: "Question", detail: safe ? null : questionText(input) || null };
		case "browser":
			return { status: "Browser", detail: visible(input.action ?? input.url) };
		default: {
			const detail =
				input.intent ?? input.description ?? input.command ?? input.query ?? input.pattern ?? path ?? input.action;
			return { status: oneLine(prettyToolName(toolName), 60), detail: visible(detail) };
		}
	}
}

export function todoPhasesFromDetails(details: unknown): unknown[] | null {
	const value = asObject(details);
	if (!value || value.op === "view") return null;
	return Array.isArray(value.phases) ? value.phases : null;
}

export function todoPhasesFromEntry(entry: unknown): unknown[] | null {
	const value = asObject(entry);
	if (!value) return null;
	if (value.type === "custom" && value.customType === "user_todo_edit") {
		const data = asObject(value.data);
		return data && Array.isArray(data.phases) ? data.phases : null;
	}
	if (value.type !== "message") return null;
	const message = asObject(value.message);
	if (!message) return null;
	if (message.role !== "toolResult" || message.toolName !== "todo" || message.isError === true) return null;
	return todoPhasesFromDetails(message.details);
}

export function todoProgressLine(todos: TodoSummary | null): string | null {
	if (!todos || todos.total === 0) return null;
	let line = `${todos.completed}/${todos.total} todos complete`;
	if (todos.blocked > 0) line += ` · ${todos.blocked} blocked`;
	if (todos.active) line += ` · ${todos.active}`;
	return line;
}

export function summarizeTodos(phases: unknown): TodoSummary | null {
	if (!Array.isArray(phases) || phases.length === 0) return null;
	let total = 0;
	let completed = 0;
	let pending = 0;
	let inProgress = 0;
	let blocked = 0;
	let abandoned = 0;
	let active: string | null = null;
	let blockedTask: string | null = null;

	for (const rawPhase of phases) {
		const phase = asObject(rawPhase);
		if (!phase || !Array.isArray(phase.tasks)) continue;
		for (const rawTask of phase.tasks) {
			const task = asObject(rawTask);
			if (!task || typeof task.content !== "string") continue;
			total++;
			switch (task.status) {
				case "completed":
					completed++;
					break;
				case "abandoned":
					abandoned++;
					break;
				case "blocked":
					blocked++;
					blockedTask ??= task.content;
					break;
				case "in_progress":
					inProgress++;
					active ??= task.content;
					break;
				default:
					pending++;
					active ??= task.content;
					break;
			}
		}
	}

	if (total === 0) return null;
	return {
		total,
		completed,
		pending,
		inProgress,
		blocked,
		abandoned,
		progress: completed / total,
		active,
		blockedTask,
	};
}

/** Read a percentage or n/m out of a status line, for the Live Activity progress bar. */
export function parseProgress(value: string): number | null {
	const percent = value.match(/(\d{1,3}(?:\.\d+)?)\s*%/);
	if (percent) {
		const number = Number(percent[1]) / 100;
		if (Number.isFinite(number)) return Math.min(1, Math.max(0, number));
	}
	const fraction = value.match(/(\d+)\s*(?:\/|of)\s*(\d+)/i);
	if (fraction) {
		const numerator = Number(fraction[1]);
		const denominator = Number(fraction[2]);
		if (denominator > 0) return Math.min(1, Math.max(0, numerator / denominator));
	}
	return null;
}
