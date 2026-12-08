import { oneLine } from "./format";

export type ActivitySymbol = "terminal" | "code" | "build" | "success" | "warning";
export type ActivityStyle = "standard" | "ring" | "hero" | "terminal" | "steps";

export interface ActivityState {
	title: string;
	status: string;
	detail?: string | null;
	progress?: number | null;
	symbol?: ActivitySymbol;
	accentColor?: string;
	style?: ActivityStyle;
}

export interface SidetoneResponse {
	status: number;
	body: Record<string, unknown>;
	retryAfterMs?: number;
}

interface ActivityBody extends ActivityState {
	detail: string | null;
	progress: number | null;
	symbol: ActivitySymbol;
	accentColor: string;
	style: ActivityStyle;
}

const MIN_TIMEOUT_MS = 500;

async function requestJson(
	url: string,
	method: "POST" | "PATCH",
	payload: object,
	idempotencyKey: string | undefined,
	timeoutMs: number,
): Promise<SidetoneResponse> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), Math.max(MIN_TIMEOUT_MS, timeoutMs));
	try {
		const headers: Record<string, string> = { "Content-Type": "application/json" };
		if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
		const response = await fetch(url, {
			method,
			headers,
			body: JSON.stringify(payload),
			signal: controller.signal,
		});
		const text = await response.text();
		let body: Record<string, unknown> = {};
		if (text) {
			try {
				const parsed: unknown = JSON.parse(text);
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					body = parsed as Record<string, unknown>;
				}
			} catch {
				body = { raw: text.slice(0, 500) };
			}
		}
		const retryAfter = Number(body.retryAfterSeconds);
		return {
			status: response.status,
			body,
			retryAfterMs: Number.isFinite(retryAfter) ? retryAfter * 1000 : undefined,
		};
	} finally {
		clearTimeout(timer);
	}
}

/** Thin client for the two webhook APIs. The webhook token is the only credential. */
export class SidetoneClient {
	readonly #baseUrl: string;

	constructor(webhookUrl: string) {
		this.#baseUrl = webhookUrl.replace(/\/+$/, "");
	}

	notify(payload: object, idempotencyKey: string, timeoutMs = 8000): Promise<SidetoneResponse> {
		return requestJson(this.#baseUrl, "POST", payload, idempotencyKey, timeoutMs);
	}

	startActivity(payload: object, idempotencyKey: string): Promise<SidetoneResponse> {
		return requestJson(`${this.#baseUrl}/live-activities`, "POST", payload, idempotencyKey, 8000);
	}

	updateActivity(
		identifier: string,
		payload: object,
		idempotencyKey: string,
	): Promise<SidetoneResponse> {
		return requestJson(
			`${this.#baseUrl}/live-activities/${encodeURIComponent(identifier)}`,
			"PATCH",
			payload,
			idempotencyKey,
			8000,
		);
	}

	endActivity(
		identifier: string,
		payload: object,
		idempotencyKey: string,
		timeoutMs = 1500,
	): Promise<SidetoneResponse> {
		return requestJson(
			`${this.#baseUrl}/live-activities/${encodeURIComponent(identifier)}/end`,
			"POST",
			payload,
			idempotencyKey,
			timeoutMs,
		);
	}
}

export interface ActivityControllerOptions {
	key: string;
	minUpdateIntervalMs?: number;
	schedule?: (callback: () => void, delayMs: number) => { cancel(): void };
	log?: (message: string, error?: unknown) => void;
	onUnavailable?: (message: string) => void;
}

interface TimerHandle {
	cancel(): void;
}

const DEFAULT_ACTIVITY: ActivityBody = {
	title: "omp",
	status: "Working",
	detail: null,
	progress: null,
	symbol: "terminal",
	accentColor: "#64D2FF",
	style: "standard",
};

function normalizeState(state: ActivityState): ActivityBody {
	const progress = typeof state.progress === "number" ? Math.min(1, Math.max(0, state.progress)) : null;
	return {
		title: oneLine(state.title, 80) || "omp",
		status: oneLine(state.status, 60) || "Working",
		detail: state.detail === null || state.detail === undefined ? null : oneLine(state.detail, 240) || null,
		progress,
		symbol: state.symbol ?? "terminal",
		accentColor: /^#[0-9a-fA-F]{6}$/.test(state.accentColor ?? "") ? state.accentColor! : "#64D2FF",
		style: state.style ?? "standard",
	};
}

function activitySignature(state: ActivityBody): string {
	return JSON.stringify(state);
}

/**
 * Keeps one Live Activity in sync with a desired state. Updates are coalesced
 * and serialized; a failed start/update is retried with backoff. The controller
 * never ends an activity it did not start or adopt.
 */
export class ActivityController {
	readonly #client: SidetoneClient;
	readonly #key: string;
	readonly #minUpdateIntervalMs: number;
	readonly #schedule: (callback: () => void, delayMs: number) => TimerHandle;
	readonly #log: (message: string, error?: unknown) => void;
	readonly #onUnavailable: (message: string) => void;

	#desired: ActivityBody | undefined;
	#startPayload: ActivityBody | undefined;
	#activityId: string | undefined;
	#started = false;
	#ended = false;
	#disabled = false;
	#restarting = false;
	#sending: Promise<void> | undefined;
	#endPromise: Promise<void> | undefined;
	#timer: TimerHandle | undefined;
	#lastAttempt = 0;
	#lastSignature = "";
	#failures = 0;
	#restarts = 0;
	#startAttempt = 0;
	#identifierCounter = 0;

	constructor(client: SidetoneClient, options: ActivityControllerOptions) {
		this.#client = client;
		this.#key = options.key;
		this.#minUpdateIntervalMs = Math.max(0, options.minUpdateIntervalMs ?? 1500);
		this.#schedule =
			options.schedule ??
			((callback, delayMs) => {
				const timer = setTimeout(callback, delayMs);
				timer.unref?.();
				return { cancel: () => clearTimeout(timer) };
			});
		this.#log = options.log ?? (() => {});
		this.#onUnavailable = options.onUnavailable ?? (() => {});
	}

	get activityId(): string | undefined {
		return this.#activityId;
	}

	get active(): boolean {
		return this.#started && !this.#ended && !this.#disabled;
	}

	set(state: ActivityState): void {
		if (this.#ended || this.#disabled) return;
		this.#desired = normalizeState(state);
		this.#kick();
	}

	/** Send pending changes now. Used by tests and by commands that need determinism. */
	async flush(): Promise<void> {
		for (let attempt = 0; attempt < 10; attempt++) {
			this.#clearTimer();
			this.#kick();
			if (this.#sending) {
				await this.#sending;
				continue;
			}
			if (!this.#desired || this.#ended || this.#disabled) return;
			if (this.#lastSignature === activitySignature(this.#desired)) return;
			if (this.#lastAttempt > Date.now()) return;
		}
	}

	/**
	 * End the activity immediately. The final status is sent explicitly because
	 * the end route otherwise defaults to "Complete". Safe to call twice.
	 */
	async end(final?: Partial<ActivityState>, timeoutMs = 1500): Promise<void> {
		if (this.#ended) {
			await this.#endPromise;
			return;
		}
		if (final) {
			this.#desired = normalizeState({ ...(this.#desired ?? DEFAULT_ACTIVITY), ...final });
		}
		this.#ended = true;
		this.#clearTimer();
		// Prefer sending end immediately. A start still in flight usually settles
		// long before shutdown, but give it a moment so its activityId is usable.
		if (!this.#activityId && this.#sending) {
			const settleWait = Promise.withResolvers<void>();
			setTimeout(settleWait.resolve, 250);
			await Promise.race([this.#sending.catch(() => {}), settleWait.promise]);
		}
		await this.#endActivity(timeoutMs);
	}

	/**
	 * End the current activity and start a fresh one. Used when a new prompt
	 * arrives after an idle turn: a card the user dismissed on the phone must
	 * be started again, because updates to a dismissed card are invisible.
	 */
	async restart(state: ActivityState): Promise<void> {
		if (this.#ended || this.#disabled) return;
		this.#desired = normalizeState(state);
		if (!this.#started) {
			this.#kick();
			return;
		}
		if (this.#restarting) return;
		this.#restarting = true;
		const previousId = this.#activityId;
		const previousState = this.#desired;
		this.#started = false;
		this.#activityId = undefined;
		this.#startPayload = undefined;
		this.#lastSignature = "";
		this.#startAttempt++;
		this.#lastAttempt = 0;
		try {
			if (this.#sending) await this.#sending.catch(() => {});
			if (previousId) {
				try {
					await this.#client.endActivity(
						previousId,
						{ ...previousState, dismissAfterSeconds: 0 },
						this.#identifier("reopen-end"),
						1000,
					);
				} catch (error) {
					this.#log("Sidetone could not close the previous Live Activity", error);
				}
			}
		} finally {
			this.#restarting = false;
			if (!this.#ended && !this.#disabled) this.#kick();
		}
	}

	#endActivity(timeoutMs: number): Promise<void> {
		if (!this.#activityId || this.#disabled) return Promise.resolve();
		this.#endPromise ??= (async () => {
			const state = this.#desired ?? DEFAULT_ACTIVITY;
			const identifier = this.#activityId!;
			try {
				const response = await this.#client.endActivity(
					identifier,
					{ ...state, dismissAfterSeconds: 0 },
					this.#identifier("end"),
					timeoutMs,
				);
				if (response.status >= 400 && response.status !== 404 && response.status !== 409) {
					this.#log(`Sidetone could not end the Live Activity (${response.status})`);
				}
			} catch (error) {
				this.#log("Sidetone could not end the Live Activity", error);
			} finally {
				this.#activityId = undefined;
			}
		})();
		return this.#endPromise;
	}

	#kick(): void {
		if (this.#ended || this.#disabled || this.#restarting || this.#sending || this.#timer || !this.#desired) return;
		if (this.#started && this.#lastSignature === activitySignature(this.#desired)) return;
		const wait = Math.max(0, this.#minUpdateIntervalMs - (Date.now() - this.#lastAttempt));
		if (wait > 0) {
			try {
				this.#timer = this.#schedule(() => {
					this.#timer = undefined;
					this.#kick();
				}, wait);
			} catch (error) {
				this.#disable("Sidetone activity timer could not be scheduled", error);
			}
			return;
		}
		this.#lastAttempt = Date.now();
		this.#sending = this.#send().finally(() => {
			this.#sending = undefined;
			if (!this.#ended && !this.#disabled && this.#desired) {
				this.#kick();
			}
		});
	}

	async #send(): Promise<void> {
		const desired = this.#desired;
		if (!desired) return;
		const signature = activitySignature(desired);

		if (!this.#started) {
			this.#startPayload ??= desired;
			const response = await this.#start(this.#startPayload);
			if (response === "started" || response === "adopted") {
				this.#lastSignature = response === "started" ? signature : "";
				this.#failures = 0;
				this.#restarts = 0;
				if (this.#ended) void this.#endActivity(1200);
			} else if (response === "retry") {
				// The pending state stays; #retry scheduled the next attempt.
			}
			return;
		}

		const identifier = this.#activityId;
		if (!identifier) {
			this.#started = false;
			return;
		}
		try {
			const response = await this.#client.updateActivity(identifier, desired, this.#identifier("update"));
			if (response.status >= 200 && response.status < 300) {
				this.#lastSignature = signature;
				this.#failures = 0;
				this.#restarts = 0;
				return;
			}
			if (response.status === 409) {
				if (this.#restarts < 3) {
					this.#restarts++;
					this.#started = false;
					this.#activityId = undefined;
					this.#startPayload = undefined;
					this.#lastSignature = "";
					this.#startAttempt++;
					this.#log("Sidetone Live Activity was terminal; starting a new one");
					return;
				}
				this.#disable("Sidetone Live Activity repeatedly became terminal");
				return;
			}
			if (response.status === 404 || response.status === 400) {
				this.#disable(`Sidetone rejected the Live Activity update (${response.status})`);
				return;
			}
			this.#retry(response);
		} catch (error) {
			this.#retry(undefined, error);
		}
	}

	async #start(desired: ActivityBody): Promise<"started" | "adopted" | "retry" | "disabled"> {
		try {
			const response = await this.#client.startActivity(
				{ ...desired, key: this.#key, expiresInSeconds: 28_800, staleAfterSeconds: 3_600 },
				oneLine(`omp-${this.#key}-start-${this.#startAttempt}`, 200),
			);
			if (response.status === 201 || response.status === 200) {
				const accepted = typeof response.body.accepted === "number" ? response.body.accepted : 1;
				const status = typeof response.body.status === "string" ? response.body.status : "active";
				if (accepted === 0 || status === "failed") {
					const message =
						typeof response.body.message === "string" && response.body.message
							? response.body.message
							: "No Live Activity-capable iPhone accepted the request.";
					this.#unavailable(message);
					return "disabled";
				}
				const activityId = response.body.activityId;
				if (typeof activityId !== "string" || !activityId) {
					this.#disable("Sidetone start response did not include an activityId");
					return "disabled";
				}
				this.#activityId = activityId;
				this.#started = true;
				this.#startPayload = undefined;
				this.#failures = 0;
				return "started";
			}
			if (response.status === 409 && response.body.code === "ACTIVE_ACTIVITY_CONFLICT") {
				const activityId = response.body.activityId;
				if (typeof activityId === "string" && activityId) {
					this.#activityId = activityId;
					this.#started = true;
					this.#startPayload = undefined;
					this.#lastSignature = "";
					this.#failures = 0;
					this.#log("Sidetone adopted the Live Activity already on this device");
					return "adopted";
				}
				this.#disable("Another Sidetone Live Activity occupies this device");
				return "disabled";
			}
			if (response.status === 400 || response.status === 404) {
				this.#disable(`Sidetone rejected the Live Activity start (${response.status})`);
				return "disabled";
			}
			this.#retry(response);
			return "retry";
		} catch (error) {
			this.#retry(undefined, error);
			return "retry";
		}
	}

	#retry(response: SidetoneResponse | undefined, error?: unknown): void {
		this.#failures++;
		if (this.#failures > 8 && (response === undefined || response.status >= 500)) {
			this.#disable("Sidetone Live Activity requests kept failing", error);
			return;
		}
		const backoffMs =
			response?.retryAfterMs ?? Math.min(60_000, 1000 * 2 ** Math.min(this.#failures, 6));
		this.#lastAttempt = Date.now() + backoffMs - this.#minUpdateIntervalMs;
		this.#log(
			response
				? `Sidetone Live Activity request failed (${response.status}); retrying in ${Math.ceil(backoffMs / 1000)}s`
				: "Sidetone Live Activity request failed; retrying",
			error,
		);
	}

	#identifier(kind: string): string {
		this.#identifierCounter++;
		return oneLine(`omp-${this.#key}-${kind}-${this.#identifierCounter}`, 200);
	}

	#clearTimer(): void {
		this.#timer?.cancel();
		this.#timer = undefined;
	}

	#disable(message: string, error?: unknown): void {
		if (this.#disabled) return;
		this.#disabled = true;
		this.#clearTimer();
		this.#log(message, error);
	}

	#unavailable(message: string): void {
		if (this.#disabled) return;
		this.#disabled = true;
		this.#clearTimer();
		this.#log(`Sidetone Live Activity unavailable: ${message}`);
		this.#onUnavailable(message);
	}
}
