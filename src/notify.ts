import { oneLine } from "./format";

const ANSI_PATTERN = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g;
const CONTROL_PATTERN = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export interface NotificationCopy {
	summary: string;
	body: string;
}

/** Strip terminal escapes and control bytes so raw tool output is safe to display. */
export function cleanNotificationText(value: unknown, max = 4000): string {
	if (value === undefined || value === null) return "";
	const text = String(value)
		.replace(ANSI_PATTERN, "")
		.replace(/\r\n?/g, "\n")
		.replace(CONTROL_PATTERN, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return text.slice(0, max);
}

/** Short, readable notification detail: drop code fences and stack-trace rows. */
export function prettyPreview(value: unknown, max = 300): string {
	const text = cleanNotificationText(value, 4000)
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/^#{1,6}\s+/gm, "")
		.replace(/\*\*([^*]+)\*\*/g, "$1");
	return oneLine(text, max);
}

export function errorExcerpt(value: unknown, max = 600): string {
	const lines = cleanNotificationText(value, 4000)
		.split("\n")
		.map(line => line.trim())
		.filter(Boolean);
	const useful = lines.filter(
		line =>
			!/^at\s+/.test(line) &&
			!/^node:internal\//.test(line) &&
			!/^Node\.js v/i.test(line) &&
			!/^Caused by:/i.test(line),
	);
	const excerpt = useful.slice(0, 3).join(" ") || lines[0] || "";
	return oneLine(excerpt, max);
}

export interface NotificationOptions {
	detail?: string | null;
	meta?: string[];
	footer?: string;
}

/**
 * Build the two strings Sidetone actually renders: a one-line summary for the
 * banner/list and a short plain-text body for the detail view.
 */
export function formatNotification(headline: string, options: NotificationOptions = {}): NotificationCopy {
	const title = oneLine(cleanNotificationText(headline, 140), 140) || "omp";
	const meta = (options.meta ?? [])
		.map(value => oneLine(cleanNotificationText(value, 80), 80))
		.filter(Boolean);
	const summary = oneLine([title, ...meta].join(" · "), 500);
	const detail = cleanNotificationText(options.detail, 1200);
	const footer = oneLine(cleanNotificationText(options.footer, 160), 160);
	const body = [detail, footer].filter(Boolean).join("\n\n").trim();
	return { summary, body: body || summary };
}
