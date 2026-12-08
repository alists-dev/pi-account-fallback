import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FailureReason } from "./classifier.ts";

export type AccountHealth = {
	cooldownUntil: number;
	consecutiveFailures: number;
	lastReason?: FailureReason;
	lastFailureAt?: number;
};

export type ProviderFallbackConfig = {
	enabled: boolean;
	/** Automatically retry the failed turn after switching to a fallback account (default: true). */
	autoRetry: boolean;
	/** Priority order of accounts for fallback (may include "default" for Pi built-in login). */
	order: string[];
	/** Accounts explicitly excluded from automatic fallback (position in `order` is kept). */
	disabledAccounts: string[];
	/** Wildcard patterns (e.g. "exp-*") automatically excluded from fallback. */
	excludePatterns: string[];
	/** Per-account cooldown and failure tracking. */
	health: Record<string, AccountHealth>;
};

export type FallbackConfig = {
	version: 1;
	providers: Record<string, ProviderFallbackConfig>;
};

export const CONFIG_FILENAME = "fallback-account.json";
export const LEGACY_CONFIG_FILENAME = "pi-accounts-round-robin.json";

export function emptyProviderConfig(): ProviderFallbackConfig {
	return {
		enabled: false,
		autoRetry: true,
		order: [],
		disabledAccounts: [],
		excludePatterns: [],
		health: {},
	};
}

export function emptyConfig(): FallbackConfig {
	return { version: 1, providers: {} };
}

function dedupeStrings(values: unknown): string[] {
	if (!Array.isArray(values)) return [];
	const seen = new Set<string>();
	const result: string[] = [];
	for (const item of values) {
		if (typeof item === "string" && item.trim() && !seen.has(item)) {
			seen.add(item);
			result.push(item);
		}
	}
	return result;
}

function normalizeHealth(raw: unknown): Record<string, AccountHealth> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const result: Record<string, AccountHealth> = {};
	for (const [name, entry] of Object.entries(raw)) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const item = entry as Partial<AccountHealth>;
		const cooldownUntil = typeof item.cooldownUntil === "number" && Number.isFinite(item.cooldownUntil) ? item.cooldownUntil : 0;
		const consecutiveFailures =
			typeof item.consecutiveFailures === "number" && Number.isFinite(item.consecutiveFailures) && item.consecutiveFailures >= 0
				? Math.floor(item.consecutiveFailures)
				: 0;
		const health: AccountHealth = { cooldownUntil, consecutiveFailures };
		if (item.lastReason === "rate_limit" || item.lastReason === "overload" || item.lastReason === "quota_exhausted") {
			health.lastReason = item.lastReason;
		}
		if (typeof item.lastFailureAt === "number" && Number.isFinite(item.lastFailureAt)) {
			health.lastFailureAt = item.lastFailureAt;
		}
		result[name] = health;
	}
	return result;
}

function normalizeProviderConfig(raw: unknown): ProviderFallbackConfig {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyProviderConfig();
	const item = raw as Partial<ProviderFallbackConfig>;
	return {
		enabled: item.enabled === true,
		autoRetry: item.autoRetry !== false,
		order: dedupeStrings(item.order),
		disabledAccounts: dedupeStrings(item.disabledAccounts),
		excludePatterns: dedupeStrings(item.excludePatterns),
		health: normalizeHealth(item.health),
	};
}

function migrateLegacyConfig(raw: unknown): FallbackConfig {
	const migrated = emptyConfig();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return migrated;
	const legacy = raw as {
		providers?: Record<
			string,
			{
				roundRobin?: unknown;
				order?: unknown;
				disabledAccounts?: unknown;
				cooldownUntil?: Record<string, unknown>;
			}
		>;
	};
	for (const [providerId, entry] of Object.entries(legacy.providers ?? {})) {
		if (!entry || typeof entry !== "object") continue;
		const health: Record<string, AccountHealth> = {};
		if (entry.cooldownUntil && typeof entry.cooldownUntil === "object") {
			for (const [name, until] of Object.entries(entry.cooldownUntil)) {
				if (typeof until === "number" && Number.isFinite(until) && until > Date.now()) {
					health[name] = { cooldownUntil: until, consecutiveFailures: 1 };
				}
			}
		}
		migrated.providers[providerId] = {
			enabled: entry.roundRobin === true,
			autoRetry: true,
			order: dedupeStrings(entry.order),
			disabledAccounts: dedupeStrings(entry.disabledAccounts),
			excludePatterns: [],
			health,
		};
	}
	return migrated;
}

export class FallbackStore {
	readonly configPath: string;
	readonly legacyPath: string;
	config: FallbackConfig;
	private lastMtimeMs = 0;

	constructor(agentDir: string) {
		this.configPath = join(agentDir, CONFIG_FILENAME);
		this.legacyPath = join(agentDir, LEGACY_CONFIG_FILENAME);
		this.config = this.load();
	}

	private readDiskConfig(): FallbackConfig | undefined {
		if (!existsSync(this.configPath)) return undefined;
		try {
			const stat = statSync(this.configPath);
			const raw = JSON.parse(readFileSync(this.configPath, "utf8")) as Partial<FallbackConfig>;
			const providers: Record<string, ProviderFallbackConfig> = {};
			if (raw.providers && typeof raw.providers === "object") {
				for (const [providerId, entry] of Object.entries(raw.providers)) {
					providers[providerId] = normalizeProviderConfig(entry);
				}
			}
			this.lastMtimeMs = stat.mtimeMs;
			return { version: 1, providers };
		} catch {
			return undefined;
		}
	}

	load(): FallbackConfig {
		const disk = this.readDiskConfig();
		if (disk) return disk;

		if (existsSync(this.legacyPath)) {
			try {
				const raw = JSON.parse(readFileSync(this.legacyPath, "utf8")) as unknown;
				const migrated = migrateLegacyConfig(raw);
				this.config = migrated;
				this.save();
				return migrated;
			} catch {
				return emptyConfig();
			}
		}

		return emptyConfig();
	}

	/**
	 * Reload config from disk if another Pi session/process updated `fallback-account.json`.
	 * Returns `true` if a newer version was loaded.
	 */
	syncFromDisk(): boolean {
		if (!existsSync(this.configPath)) return false;
		try {
			const stat = statSync(this.configPath);
			if (stat.mtimeMs <= this.lastMtimeMs) return false;
			const disk = this.readDiskConfig();
			if (!disk) return false;
			this.config = disk;
			return true;
		} catch {
			return false;
		}
	}

	provider(providerId: string): ProviderFallbackConfig {
		return (this.config.providers[providerId] ??= emptyProviderConfig());
	}

	save(options?: { skipMerge?: boolean }): void {
		const dir = dirname(this.configPath);
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

		// Merge newer cooldowns from concurrent Pi processes before writing, unless explicitly resetting.
		if (!options?.skipMerge && existsSync(this.configPath)) {
			try {
				const stat = statSync(this.configPath);
				if (stat.mtimeMs > this.lastMtimeMs) {
					const disk = this.readDiskConfig();
					if (disk) {
						const now = Date.now();
						for (const [providerId, diskProvider] of Object.entries(disk.providers)) {
							const local = this.config.providers[providerId];
							if (!local) {
								this.config.providers[providerId] = diskProvider;
								continue;
							}
							for (const [accName, diskHealth] of Object.entries(diskProvider.health)) {
								if (diskHealth.cooldownUntil <= now) continue;
								const localHealth = local.health[accName];
								if (!localHealth || diskHealth.cooldownUntil > localHealth.cooldownUntil) {
									local.health[accName] = diskHealth;
								}
							}
						}
					}
				}
			} catch {
				// Best-effort merge; proceed with atomic write.
			}
		}

		const tempPath = `${this.configPath}.${process.pid}.tmp`;
		writeFileSync(tempPath, `${JSON.stringify(this.config, null, 2)}\n`, { mode: 0o600 });
		chmodSync(tempPath, 0o600);
		renameSync(tempPath, this.configPath);
		chmodSync(this.configPath, 0o600);
		try {
			this.lastMtimeMs = statSync(this.configPath).mtimeMs;
		} catch {
			this.lastMtimeMs = Date.now();
		}
	}
}
