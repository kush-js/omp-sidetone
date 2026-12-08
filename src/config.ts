import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type NotifyMode = "important" | "all" | "off";
export type DetailMode = "full" | "safe";

export interface SidetoneConfig {
	/** Webhook URL from the Sidetone dashboard; both the Notification and Activity APIs use it. */
	webhookUrl?: string;
	/** Which events produce an iPhone notification. Live Activity updates are independent. */
	notify: NotifyMode;
	/** "safe" omits commands, prompts, file paths, assistant text, and error bodies. */
	detail: DetailMode;
	/** Inbox project for notifications. */
	project: string;
	/** Sender name for notifications and the Live Activity title prefix. */
	title: string;
	/** Minimum gap between Live Activity updates, in milliseconds. */
	minUpdateIntervalMs: number;
	/** Reopen the Live Activity on the first prompt of each turn after a completed turn. */
	reopenOnPrompt: boolean;
	/** SIDETONE_DISABLED=1 turns the extension off for this process. */
	disabled: boolean;
}

const DEFAULT_CONFIG: SidetoneConfig = {
	notify: "important",
	detail: "full",
	project: "omp",
	title: "omp",
	minUpdateIntervalMs: 1500,
	reopenOnPrompt: true,
	disabled: false,
};

function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".omp", "agent");
}

export function configPath(): string {
	return join(agentDir(), "sidetone.json");
}

function readFileConfig(): Partial<SidetoneConfig> {
	try {
		return JSON.parse(readFileSync(configPath(), "utf8")) as Partial<SidetoneConfig>;
	} catch {
		return {};
	}
}

function pickNotify(value: unknown, fallback: NotifyMode): NotifyMode {
	return value === "important" || value === "all" || value === "off" ? value : fallback;
}

function pickDetail(value: unknown, fallback: DetailMode): DetailMode {
	return value === "full" || value === "safe" ? value : fallback;
}

function pickString(value: unknown, fallback: string, max: number): string {
	if (typeof value !== "string") return fallback;
	const text = value.trim();
	return text ? text.slice(0, max) : fallback;
}

function pickPositiveInt(value: unknown, fallback: number, min: number, max: number): number {
	const number = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(number)) return fallback;
	return Math.min(max, Math.max(min, Math.round(number)));
}

export function loadConfig(): SidetoneConfig {
	const file = readFileConfig();
	const envWebhook = process.env.SIDETONE_WEBHOOK_URL?.trim();
	const fileWebhook = typeof file.webhookUrl === "string" ? file.webhookUrl.trim() : "";
	const disabled = process.env.SIDETONE_DISABLED === "1" || process.env.SIDETONE_DISABLED === "true";
	const reopenValue = process.env.SIDETONE_REOPEN?.trim().toLowerCase();
	const fileReopen = typeof file.reopenOnPrompt === "boolean" ? file.reopenOnPrompt : DEFAULT_CONFIG.reopenOnPrompt;
	const reopenOnPrompt =
		reopenValue === undefined || reopenValue === ""
			? fileReopen
			: !["0", "false", "off", "no"].includes(reopenValue);

	return {
		webhookUrl: envWebhook || fileWebhook || undefined,
		notify: pickNotify(process.env.SIDETONE_NOTIFY ?? file.notify, DEFAULT_CONFIG.notify),
		detail: pickDetail(process.env.SIDETONE_DETAIL ?? file.detail, DEFAULT_CONFIG.detail),
		project: pickString(process.env.SIDETONE_PROJECT ?? file.project, DEFAULT_CONFIG.project, 80),
		title: pickString(process.env.SIDETONE_TITLE ?? file.title, DEFAULT_CONFIG.title, 80),
		minUpdateIntervalMs: pickPositiveInt(
			process.env.SIDETONE_MIN_UPDATE_MS ?? file.minUpdateIntervalMs,
			DEFAULT_CONFIG.minUpdateIntervalMs,
			250,
			60_000,
		),
		reopenOnPrompt,
		disabled,
	};
}

export function saveConfig(patch: Partial<SidetoneConfig>): SidetoneConfig {
	const current = readFileConfig();
	const next = { ...current, ...patch };
	const path = configPath();
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(next, null, "\t")}\n`, { mode: 0o600 });
	try {
		chmodSync(path, 0o600);
	} catch {
		// The file already exists on a filesystem without POSIX modes.
	}
	return loadConfig();
}

function isLoopback(hostname: string): boolean {
	return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

/**
 * Sidetone webhooks are https://sidetone.page/hooks/whk_… URLs. Plain HTTP is
 * accepted only for a local mock server, so a typo cannot send the token in clear.
 */
export function normalizeWebhookUrl(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw.trim());
	} catch {
		throw new Error("webhook URL is not a valid URL");
	}
	if (url.username || url.password) throw new Error("webhook URL must not contain credentials");
	if (url.search || url.hash) throw new Error("webhook URL must not contain a query or fragment");
	if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
		throw new Error("webhook URL must be https:// (http:// is allowed only for localhost)");
	}
	const path = url.pathname.replace(/\/+$/, "");
	if (!/^\/hooks\/[^/]+$/.test(path)) {
		throw new Error("webhook URL must look like https://sidetone.page/hooks/whk_…");
	}
	return `${url.origin}${path}`;
}

export function webhookSummary(webhookUrl: string | undefined): string {
	if (!webhookUrl) return "not configured";
	try {
		return new URL(webhookUrl).origin;
	} catch {
		return "invalid";
	}
}
