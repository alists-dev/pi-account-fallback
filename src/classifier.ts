export type FailureReason = "rate_limit" | "overload" | "quota_exhausted";

export type FailureClassification = {
	reason: FailureReason;
	label: string;
	cooldownMs: number;
};

const MINUTE = 60_000;
const MAX_COOLDOWN_MS = 6 * 60 * MINUTE; // 6 hours cap

const RATE_LIMIT_BACKOFF_MS = [2 * MINUTE, 5 * MINUTE, 15 * MINUTE, 30 * MINUTE, 60 * MINUTE];
const OVERLOAD_BACKOFF_MS = [60_000, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE];
const QUOTA_BACKOFF_MS = [30 * MINUTE, 60 * MINUTE, 2 * 60 * MINUTE];

const QUOTA_PATTERNS = [
	/insufficient[_ ]quota/i,
	/quota[_ ]exceeded/i,
	/usage[_ ]limit/i,
	/limit[_ ](?:reached|exhausted|exceeded)/i,
	/billing[_ ](?:limit|hard[_ ]limit|not[_ ]active)/i,
	/credit[_ ](?:balance|exhausted|limit)/i,
	/out of (?:credits|quota|usage)/i,
	/weekly limit/i,
	/5[- ]?hour limit/i,
	/plan limit/i,
	/exceeded your current quota/i,
];

const RATE_LIMIT_PATTERNS = [
	/\b429\b/,
	/too many requests/i,
	/rate[- ]?limit/i,
	/requests per min/i,
	/tokens per min/i,
	/throttl/i,
];

const OVERLOAD_PATTERNS = [
	/\b529\b/,
	/\b50[0234]\b/,
	/overloaded/i,
	/service unavailable/i,
	/bad gateway/i,
	/gateway timeout/i,
	/capacity/i,
	/temporarily unavailable/i,
	/server[_ ]error/i,
];

/**
 * Case-insensitive header lookup.
 */
export function getHeader(headers: Record<string, string> | undefined, name: string): string | undefined {
	if (!headers || typeof headers !== "object") return undefined;
	const target = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === target && typeof value === "string") return value.trim();
	}
	return undefined;
}

/**
 * Parse Retry-After or x-ratelimit-reset-* header into milliseconds.
 */
export function parseRetryAfterMs(headers: Record<string, string> | undefined, now = Date.now()): number | undefined {
	const retryAfter = getHeader(headers, "retry-after");
	if (retryAfter) {
		const seconds = Number(retryAfter);
		if (Number.isFinite(seconds) && seconds >= 0) {
			return clampCooldown(Math.ceil(seconds * 1_000));
		}
		const timestamp = Date.parse(retryAfter);
		if (Number.isFinite(timestamp)) {
			return clampCooldown(Math.max(0, timestamp - now));
		}
	}

	const resetHeader =
		getHeader(headers, "x-ratelimit-reset-requests") ??
		getHeader(headers, "x-ratelimit-reset-tokens") ??
		getHeader(headers, "x-ratelimit-reset");
	if (resetHeader) {
		const parsedDuration = parseDurationStringMs(resetHeader);
		if (parsedDuration !== undefined) return clampCooldown(parsedDuration);
		const epochSeconds = Number(resetHeader);
		if (Number.isFinite(epochSeconds) && epochSeconds > 1_000_000_000) {
			return clampCooldown(Math.max(0, epochSeconds * 1_000 - now));
		}
	}

	return undefined;
}

function parseDurationStringMs(value: string): number | undefined {
	const match = value.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+)ms)?$/i);
	if (!match || !value.trim()) return undefined;
	const hours = Number(match[1] ?? 0);
	const mins = Number(match[2] ?? 0);
	const secs = Number(match[3] ?? 0);
	const ms = Number(match[4] ?? 0);
	const total = hours * 3_600_000 + mins * 60_000 + Math.ceil(secs * 1_000) + ms;
	return total > 0 ? total : undefined;
}

function clampCooldown(ms: number): number {
	return Math.max(5_000, Math.min(ms, MAX_COOLDOWN_MS));
}

function backoffFor(table: readonly number[], consecutiveFailures: number): number {
	const index = Math.max(0, Math.min(consecutiveFailures - 1, table.length - 1));
	return table[index]!;
}

/**
 * Classify an HTTP status + headers from `after_provider_response`.
 * Returns undefined for non-fallbackable statuses (e.g. 2xx, 400, 401, 404).
 */
export function classifyHttpFailure(
	status: number,
	headers: Record<string, string> | undefined,
	consecutiveFailures: number,
	now = Date.now(),
): FailureClassification | undefined {
	const headerMs = parseRetryAfterMs(headers, now);

	if (status === 402) {
		return {
			reason: "quota_exhausted",
			label: "HTTP 402 (quota/billing exhausted)",
			cooldownMs: headerMs ?? backoffFor(QUOTA_BACKOFF_MS, consecutiveFailures),
		};
	}

	if (status === 429) {
		return {
			reason: "rate_limit",
			label: "HTTP 429 (rate limit)",
			cooldownMs: headerMs ?? backoffFor(RATE_LIMIT_BACKOFF_MS, consecutiveFailures),
		};
	}

	if (status === 529 || (status >= 500 && status <= 599)) {
		return {
			reason: "overload",
			label: `HTTP ${status} (overload/server error)`,
			cooldownMs: headerMs ?? backoffFor(OVERLOAD_BACKOFF_MS, consecutiveFailures),
		};
	}

	return undefined;
}

const TRY_AGAIN_RE = /try again in\s*~?\s*(\d+(?:\.\d+)?)\s*(sec(?:ond)?s?|min(?:ute)?s?|h(?:ou)?rs?|days?)/i;

/**
 * Parse human-readable retry hints from provider error messages, e.g.
 * "Try again in ~233 min." or "Try again in 2 hours".
 */
export function parseErrorMessageRetryMs(errorMessage: string | undefined): number | undefined {
	if (!errorMessage) return undefined;
	const match = errorMessage.match(TRY_AGAIN_RE);
	if (!match) return undefined;
	const amount = Number(match[1]);
	if (!Number.isFinite(amount) || amount <= 0) return undefined;
	const unit = match[2]!.toLowerCase();
	let ms = 0;
	if (unit.startsWith("sec")) ms = amount * 1_000;
	else if (unit.startsWith("min")) ms = amount * MINUTE;
	else if (unit.startsWith("h")) ms = amount * 60 * MINUTE;
	else if (unit.startsWith("day")) ms = amount * 24 * 60 * MINUTE;
	return ms > 0 ? clampCooldown(Math.ceil(ms)) : undefined;
}

/**
 * Classify an assistant error message from `message_end` (catches mid-stream SSE errors,
 * quota-exhausted 403/429 payloads, or provider overload errors).
 */
export function classifyErrorMessage(
	errorMessage: string | undefined,
	consecutiveFailures: number,
): FailureClassification | undefined {
	if (!errorMessage || !errorMessage.trim()) return undefined;
	const hintedMs = parseErrorMessageRetryMs(errorMessage);

	if (QUOTA_PATTERNS.some((pattern) => pattern.test(errorMessage))) {
		return {
			reason: "quota_exhausted",
			label: "quota/limit exhausted",
			cooldownMs: hintedMs ?? backoffFor(QUOTA_BACKOFF_MS, consecutiveFailures),
		};
	}

	if (RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(errorMessage))) {
		return {
			reason: "rate_limit",
			label: "rate limit",
			cooldownMs: hintedMs ?? backoffFor(RATE_LIMIT_BACKOFF_MS, consecutiveFailures),
		};
	}

	if (OVERLOAD_PATTERNS.some((pattern) => pattern.test(errorMessage))) {
		return {
			reason: "overload",
			label: "overload/server error",
			cooldownMs: hintedMs ?? backoffFor(OVERLOAD_BACKOFF_MS, consecutiveFailures),
		};
	}

	return undefined;
}
