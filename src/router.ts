import type { FailureClassification } from "./classifier.ts";
import type { AccountHealth, ProviderFallbackConfig } from "./store.ts";

export type PendingFallback = {
	from: string;
	to: string;
	reason: string;
	createdAt: number;
};

/**
 * Deduplicate `after_provider_response` + `message_end` firing for the same failed turn.
 */
const DUPLICATE_FAILURE_WINDOW_MS = 3_000;

/**
 * Decay stale failure counters 1 hour after cooldown has expired so old incidents
 * do not keep accounts stuck at high backoff levels.
 */
export const STALE_BACKOFF_DECAY_MS = 60 * 60_000;

/**
 * Prune health entries whose cooldown expired at least `decayMs` ago.
 * Returns `true` if any entry was removed.
 */
export function pruneExpiredHealth(
	config: ProviderFallbackConfig,
	now = Date.now(),
	decayMs = STALE_BACKOFF_DECAY_MS,
): boolean {
	let changed = false;
	for (const [name, health] of Object.entries(config.health)) {
		if (health.cooldownUntil <= now && now - health.cooldownUntil >= decayMs) {
			delete config.health[name];
			changed = true;
		}
	}
	return changed;
}

/**
 * Return the shortest remaining cooldown (in ms) among eligible (non-excluded) accounts,
 * or `undefined` if none are in cooldown.
 */
export function soonestCooldownMs(config: ProviderFallbackConfig, now = Date.now()): number | undefined {
	let soonest: number | undefined;
	for (const name of config.order) {
		if (isAccountExcluded(config, name)) continue;
		const rem = remainingCooldownMs(config, name, now);
		if (rem > 0 && (soonest === undefined || rem < soonest)) {
			soonest = rem;
		}
	}
	return soonest;
}

/**
 * Synchronize `config.order`, `disabledAccounts`, and `health` against the current
 * account list reported by `pi-accounts`.
 * - Removes deleted accounts.
 * - Appends any newly added accounts to the end of `order` (preserving existing order).
 * Returns `true` if `config` was modified.
 */
export function syncProviderAccounts(
	config: ProviderFallbackConfig,
	availableNames: readonly string[],
	preferredFirst?: string,
): boolean {
	const availableSet = new Set(availableNames);
	let changed = false;

	const filteredOrder = config.order.filter((name) => availableSet.has(name));
	const inOrder = new Set(filteredOrder);
	const additions = availableNames.filter((name) => !inOrder.has(name));

	let nextOrder: string[];
	if (filteredOrder.length === 0 && preferredFirst && availableSet.has(preferredFirst)) {
		nextOrder = [preferredFirst, ...additions.filter((name) => name !== preferredFirst)];
	} else {
		nextOrder = [...filteredOrder, ...additions];
	}

	if (nextOrder.length !== config.order.length || nextOrder.some((name, i) => name !== config.order[i])) {
		config.order = nextOrder;
		changed = true;
	}

	const filteredDisabled = config.disabledAccounts.filter((name) => availableSet.has(name));
	if (filteredDisabled.length !== config.disabledAccounts.length) {
		config.disabledAccounts = filteredDisabled;
		changed = true;
	}

	for (const name of Object.keys(config.health)) {
		if (!availableSet.has(name)) {
			delete config.health[name];
			changed = true;
		}
	}

	return changed;
}

/**
 * Match a simple wildcard pattern (supporting `*`, case-insensitive), e.g. `exp-*`.
 */
export function matchesExcludePattern(accountName: string, pattern: string): boolean {
	const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
	return new RegExp(`^${escaped}$`, "i").test(accountName);
}

/**
 * Returns true if `accountName` is explicitly disabled or matches any `excludePatterns`.
 */
export function isAccountExcluded(config: ProviderFallbackConfig, accountName: string): boolean {
	if (config.disabledAccounts.includes(accountName)) return true;
	return config.excludePatterns.some((pattern) => matchesExcludePattern(accountName, pattern));
}

export function isAccountInCooldown(config: ProviderFallbackConfig, accountName: string, now = Date.now()): boolean {
	const health = config.health[accountName];
	return Boolean(health && health.cooldownUntil > now);
}

export function remainingCooldownMs(config: ProviderFallbackConfig, accountName: string, now = Date.now()): number {
	const health = config.health[accountName];
	if (!health || health.cooldownUntil <= now) return 0;
	return health.cooldownUntil - now;
}

/**
 * Pick the next healthy (not disabled, not in cooldown) account in circular order
 * starting *after* `currentAccount`. If `currentAccount` is not in `order`, starts from index 0.
 */
export function pickNextFallbackAccount(
	config: ProviderFallbackConfig,
	currentAccount: string | undefined,
	now = Date.now(),
): string | undefined {
	const { order } = config;
	if (order.length === 0) return undefined;

	const startIndex = currentAccount ? order.indexOf(currentAccount) : -1;

	for (let offset = 1; offset <= order.length; offset += 1) {
		const idx = (startIndex + offset) % order.length;
		const candidate = order[idx]!;
		if (candidate === currentAccount) continue;
		if (isAccountExcluded(config, candidate)) continue;
		if (isAccountInCooldown(config, candidate, now)) continue;
		return candidate;
	}

	return undefined;
}

/**
 * Record a fallback-worthy failure on `accountName` with progressive backoff deduplication.
 * If a second failure arrives within the dedup window (e.g. `message_end` right after `after_provider_response`)
 * with a longer cooldown or more specific reason (e.g. `quota_exhausted` with "Try again in ~233 min"),
 * it upgrades the existing cooldown without double-counting `consecutiveFailures`.
 */
export function recordAccountFailure(
	config: ProviderFallbackConfig,
	accountName: string,
	classify: (consecutiveFailures: number) => FailureClassification | undefined,
	now = Date.now(),
): { applied: boolean; upgraded?: boolean; classification?: FailureClassification; health?: AccountHealth } {
	const existing = config.health[accountName];
	if (existing?.lastFailureAt && now - existing.lastFailureAt < DUPLICATE_FAILURE_WINDOW_MS) {
		const classification = classify(Math.max(1, existing.consecutiveFailures));
		if (classification) {
			const candidateUntil = now + classification.cooldownMs;
			const shouldUpgrade =
				candidateUntil > existing.cooldownUntil ||
				(classification.reason === "quota_exhausted" && existing.lastReason !== "quota_exhausted");
			if (shouldUpgrade) {
				existing.cooldownUntil = Math.max(existing.cooldownUntil, candidateUntil);
				existing.lastReason = classification.reason;
				return { applied: false, upgraded: true, classification, health: existing };
			}
		}
		return { applied: false, health: existing };
	}

	const nextFailures = (existing?.consecutiveFailures ?? 0) + 1;
	const classification = classify(nextFailures);
	if (!classification) return { applied: false };

	const cooldownUntil = Math.max(existing?.cooldownUntil ?? 0, now + classification.cooldownMs);
	const health: AccountHealth = {
		cooldownUntil,
		consecutiveFailures: nextFailures,
		lastReason: classification.reason,
		lastFailureAt: now,
	};
	config.health[accountName] = health;
	return { applied: true, classification, health };
}

/**
 * Mark an account as healthy (e.g. after a successful response or manual user override).
 * Returns `true` if health state changed.
 */
export function markAccountHealthy(config: ProviderFallbackConfig, accountName: string): boolean {
	if (!config.health[accountName]) return false;
	delete config.health[accountName];
	return true;
}

/**
 * Reorder `config.order` based on user-supplied priority names.
 * Accounts not mentioned in `requestedOrder` are preserved in their existing relative order after the specified ones.
 */
export function applyCustomOrder(
	config: ProviderFallbackConfig,
	availableNames: readonly string[],
	requestedOrder: readonly string[],
): { ok: true; order: string[] } | { ok: false; unknown: string[] } {
	const availableSet = new Set(availableNames);
	const unknown = requestedOrder.filter((name) => !availableSet.has(name));
	if (unknown.length > 0) return { ok: false, unknown };

	const seen = new Set<string>();
	const nextOrder: string[] = [];
	for (const name of requestedOrder) {
		if (!seen.has(name)) {
			seen.add(name);
			nextOrder.push(name);
		}
	}
	for (const name of config.order) {
		if (availableSet.has(name) && !seen.has(name)) {
			seen.add(name);
			nextOrder.push(name);
		}
	}
	for (const name of availableNames) {
		if (!seen.has(name)) {
			seen.add(name);
			nextOrder.push(name);
		}
	}

	config.order = nextOrder;
	return { ok: true, order: nextOrder };
}

export function formatDuration(ms: number): string {
	const totalSeconds = Math.max(1, Math.ceil(ms / 1_000));
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	const remMinutes = minutes % 60;
	return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}
