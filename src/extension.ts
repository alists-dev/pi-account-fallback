import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { classifyErrorMessage, classifyHttpFailure, type FailureClassification } from "./classifier.ts";
import {
	ACCOUNTS_SELECTION_COMMITTED_CHANNEL,
	activateAccount,
	DEFAULT_ACCOUNT_ID,
	fetchTopology,
	readSessionAccountSelection,
	type ProviderTopology,
	type SelectionCommittedEvent,
} from "./protocol.ts";
import {
	applyCustomOrder,
	formatDuration,
	isAccountExcluded,
	isAccountInCooldown,
	markAccountHealthy,
	pickNextFallbackAccount,
	pruneExpiredHealth,
	recordAccountFailure,
	remainingCooldownMs,
	soonestCooldownMs,
	syncProviderAccounts,
	type PendingFallback,
} from "./router.ts";
import type { FallbackStore } from "./store.ts";

type SessionRuntime = {
	pendingFallbacks: Map<string, PendingFallback>;
	/** Set when user manually switches via /accounts so we never override their choice. */
	manualSwitchProviders: Set<string>;
	/** Refcount of in-flight activations initiated by this extension. */
	internalActivations: Map<string, number>;
	/** Count of automatic retries triggered for the current user prompt (per provider). */
	autoRetriesThisPrompt: Map<string, number>;
	/** Set when we switch accounts during before_agent_start (pi-accounts may abort the run to clear continuation). */
	abortedBySelfSwitch: Set<string>;
};

const MAX_AUTO_RETRIES_PER_PROMPT = 5;
const STATUS_KEY = "fallback-account";

function usage(): string {
	return [
		"/fallback-account status                  — show fallback status, active order, and cooldowns",
		"/fallback-account on|off                  — enable or disable automatic fallback for current provider",
		"/fallback-account auto-retry on|off       — automatically retry the failed prompt on the new account",
		"/fallback-account next                    — immediately switch to the next healthy account in order",
		"/fallback-account order <a1> <a2> ...     — set fallback priority order (can include 'default')",
		"/fallback-account enable <name|pattern>   — re-enable an account or remove an exclude pattern (e.g. exp-*)",
		"/fallback-account disable <name|pattern>  — exclude an account or wildcard pattern (e.g. exp-*, default)",
		"/fallback-account reset [name]            — clear cooldowns for all accounts or a specific account",
		"/fallback-account providers               — list managed providers and fallback status",
	].join("\n");
}

function availableAccountNames(topo: ProviderTopology): string[] {
	return [...topo.accounts.map((a) => a.name), DEFAULT_ACCOUNT_ID];
}

export function registerFallbackAccount(pi: ExtensionAPI, store: FallbackStore): void {
	const sessions = new WeakMap<object, SessionRuntime>();

	function runtimeFor(session: object): SessionRuntime {
		let state = sessions.get(session);
		if (!state) {
			state = {
				pendingFallbacks: new Map(),
				manualSwitchProviders: new Set(),
				internalActivations: new Map(),
				autoRetriesThisPrompt: new Map(),
				abortedBySelfSwitch: new Set(),
			};
			sessions.set(session, state);
		}
		return state;
	}

	async function providerTopology(providerId: string): Promise<ProviderTopology | undefined> {
		const topology = await fetchTopology(pi);
		return topology.providers.find((item) => item.providerId === providerId);
	}

	function resolveCurrentAccount(
		ctx: ExtensionContext,
		providerId: string,
		topology?: ProviderTopology,
	): string {
		const lookup = readSessionAccountSelection(ctx.sessionManager, providerId);
		if (lookup.found) return lookup.account ?? DEFAULT_ACCOUNT_ID;
		return topology?.defaultAccount ?? DEFAULT_ACCOUNT_ID;
	}

	async function performInternalActivation(
		ctx: ExtensionContext,
		providerId: string,
		accountName: string,
		modelId?: string,
		signal?: AbortSignal,
	): Promise<{ ok: true } | { ok: false; code: string }> {
		const rt = runtimeFor(ctx.sessionManager);
		const depth = (rt.internalActivations.get(providerId) ?? 0) + 1;
		rt.internalActivations.set(providerId, depth);
		try {
			const safeSignal = signal && !signal.aborted ? signal : undefined;
			const result = await activateAccount(pi, ctx.sessionManager, providerId, accountName, modelId, safeSignal);
			if (accountName === DEFAULT_ACCOUNT_ID) {
				if (result.status === "inactive") return { ok: true };
				return { ok: false, code: result.status === "error" ? result.code : "unexpected_active" };
			}
			if (result.status === "active") return { ok: true };
			return { ok: false, code: result.status === "error" ? result.code : "inactive" };
		} catch (error) {
			return { ok: false, code: error instanceof Error ? error.message : String(error) };
		} finally {
			const next = (rt.internalActivations.get(providerId) ?? 1) - 1;
			if (next <= 0) rt.internalActivations.delete(providerId);
			else rt.internalActivations.set(providerId, next);
		}
	}

	async function activateNextHealthy(
		ctx: ExtensionContext,
		providerId: string,
		modelId: string | undefined,
		startingFrom: string | undefined,
		preferredTarget?: string,
		signal?: AbortSignal,
	): Promise<{ account?: string; lastError?: string }> {
		const providerCfg = store.provider(providerId);
		const tried = new Set<string>();
		let candidate = preferredTarget ?? pickNextFallbackAccount(providerCfg, startingFrom);
		let lastError: string | undefined;

		while (candidate && !tried.has(candidate)) {
			tried.add(candidate);
			const res = await performInternalActivation(ctx, providerId, candidate, modelId, signal);
			if (res.ok) return { account: candidate };
			lastError = `${candidate}: ${res.code}`;

			if (res.code === "activation_superseded" || res.code === "cancelled" || res.code === "session_unavailable") {
				return { lastError };
			}

			recordAccountFailure(providerCfg, candidate, () => ({
				reason: "overload",
				label: `activation failed (${res.code})`,
				cooldownMs: 2 * 60_000,
			}));
			store.save();
			candidate = pickNextFallbackAccount(providerCfg, candidate);
		}

		return { lastError };
	}

	function triggerAutoRetryIfAllowed(
		ctx: ExtensionContext,
		providerId: string,
		activatedAccount: string,
	): boolean {
		const providerCfg = store.provider(providerId);
		if (!providerCfg.autoRetry) return false;
		const rt = runtimeFor(ctx.sessionManager);
		const eligibleCount = providerCfg.order.filter((name) => !isAccountExcluded(providerCfg, name)).length;
		const maxRetries = Math.min(Math.max(1, eligibleCount - 1), MAX_AUTO_RETRIES_PER_PROMPT);
		const used = rt.autoRetriesThisPrompt.get(providerId) ?? 0;
		if (used >= maxRetries) return false;
		rt.autoRetriesThisPrompt.set(providerId, used + 1);
		ctx.ui.notify(`Fallback ${providerId}: switched to "${activatedAccount}". Retrying automatically...`, "info");
		pi.sendMessage(
			{
				customType: "fallback-account-retry",
				content:
					"The previous attempt was interrupted due to an account cooldown, rate limit, overload, or quota limit and was automatically switched to a fallback account. Please answer the user's previous message directly.",
				display: false,
			},
			{ triggerTurn: true },
		);
		return true;
	}

	function updateStatusBar(ctx: ExtensionContext, providerId = ctx.model?.provider): void {
		const setStatus = (ctx.ui as { setStatus?: (key: string, value: string | undefined) => void }).setStatus;
		if (typeof setStatus !== "function") return;
		try {
			if (!providerId) {
				setStatus(STATUS_KEY, undefined);
				return;
			}
			const cfg = store.config.providers[providerId];
			if (!cfg || !cfg.enabled) {
				setStatus(STATUS_KEY, undefined);
				return;
			}
			const now = Date.now();
			const eligible = cfg.order.filter((name) => !isAccountExcluded(cfg, name));
			if (eligible.length === 0) {
				setStatus(STATUS_KEY, undefined);
				return;
			}
			const readyCount = eligible.filter((name) => !isAccountInCooldown(cfg, name, now)).length;
			if (readyCount === eligible.length) {
				// All accounts healthy — keep footer clean.
				setStatus(STATUS_KEY, undefined);
				return;
			}
			if (readyCount === 0) {
				const soonest = soonestCooldownMs(cfg, now);
				const hint = soonest ? ` (${formatDuration(soonest)})` : "";
				setStatus(STATUS_KEY, `fb: 0/${eligible.length}${hint}`);
				return;
			}
			setStatus(STATUS_KEY, `fb: ${readyCount}/${eligible.length}`);
		} catch {
			// Ignore stale UI context errors.
		}
	}

	async function switchAwayFromCooldownIfIdle(ctx: ExtensionContext, providerId: string, modelId?: string): Promise<void> {
		if (process.env.PI_ACCOUNT !== undefined) return;
		store.syncFromDisk();
		const providerCfg = store.provider(providerId);
		const pruned = pruneExpiredHealth(providerCfg);
		if (pruned) store.save();
		updateStatusBar(ctx, providerId);
		if (!providerCfg.enabled) return;

		const rt = runtimeFor(ctx.sessionManager);
		if (rt.manualSwitchProviders.has(providerId)) return;

		const topo = await providerTopology(providerId).catch(() => undefined);
		if (!topo || topo.accounts.length === 0) return;

		const activeAccount = resolveCurrentAccount(ctx, providerId, topo);
		if (syncProviderAccounts(providerCfg, availableAccountNames(topo), activeAccount)) {
			store.save();
		}

		if (activeAccount && isAccountInCooldown(providerCfg, activeAccount)) {
			const remaining = remainingCooldownMs(providerCfg, activeAccount);
			const { account: activated } = await activateNextHealthy(ctx, providerId, modelId, activeAccount);
			if (activated) {
				ctx.ui.notify(
					`Fallback ${providerId}: "${activeAccount}" is still in cooldown (${formatDuration(remaining)}); using "${activated}".`,
					"info",
				);
			}
		}
		updateStatusBar(ctx, providerId);
	}

	async function applyPendingFallbackIfNeeded(
		ctx: ExtensionContext,
		providerId: string,
		modelId?: string,
		options?: { signal?: AbortSignal; triggerAutoRetry?: boolean },
	): Promise<boolean> {
		if (process.env.PI_ACCOUNT !== undefined) return false;
		const rt = runtimeFor(ctx.sessionManager);
		const pending = rt.pendingFallbacks.get(providerId);
		if (!pending) return false;
		rt.pendingFallbacks.delete(providerId);

		if (rt.manualSwitchProviders.has(providerId)) return false;

		const providerCfg = store.provider(providerId);
		if (!providerCfg.enabled) return false;

		const topo = await providerTopology(providerId).catch(() => undefined);
		if (topo) {
			if (syncProviderAccounts(providerCfg, availableAccountNames(topo))) {
				store.save();
			}
		}

		const currentAccount = resolveCurrentAccount(ctx, providerId, topo);
		if (currentAccount && currentAccount !== pending.from) {
			return false;
		}

		const { account: activated, lastError } = await activateNextHealthy(
			ctx,
			providerId,
			modelId,
			pending.from,
			pending.to,
			options?.signal,
		);
		if (!activated) {
			const detail = lastError ? ` (${lastError})` : "";
			ctx.ui.notify(
				`Fallback ${providerId}: failed to activate a replacement account${detail}. Use /accounts to switch manually.`,
				"warning",
			);
			return false;
		}

		if (options?.triggerAutoRetry) {
			triggerAutoRetryIfAllowed(ctx, providerId, activated);
		}

		return true;
	}

	async function handleFailure(
		ctx: ExtensionContext,
		providerId: string,
		classify: (consecutiveFailures: number) => FailureClassification | undefined,
	): Promise<void> {
		if (process.env.PI_ACCOUNT !== undefined) return;
		store.syncFromDisk();
		const providerCfg = store.provider(providerId);
		if (!providerCfg.enabled) return;

		const topo = await providerTopology(providerId).catch(() => undefined);
		if (!topo || topo.accounts.length === 0) return;

		const activeAccount = resolveCurrentAccount(ctx, providerId, topo);
		const synced =
			syncProviderAccounts(providerCfg, availableAccountNames(topo), activeAccount) ||
			pruneExpiredHealth(providerCfg);

		const rt = runtimeFor(ctx.sessionManager);
		rt.manualSwitchProviders.delete(providerId);

		const recorded = recordAccountFailure(providerCfg, activeAccount, classify);
		if (!recorded.applied) {
			if (recorded.upgraded || synced) store.save();
			updateStatusBar(ctx, providerId);
			return;
		}
		if (!recorded.classification) {
			if (synced) store.save();
			updateStatusBar(ctx, providerId);
			return;
		}
		const classification = recorded.classification;

		store.save();
		updateStatusBar(ctx, providerId);

		const replacement = pickNextFallbackAccount(providerCfg, activeAccount);
		if (!replacement) {
			const soonest = soonestCooldownMs(providerCfg);
			const waitHint = soonest ? ` Soonest cooldown clears in ${formatDuration(soonest)}.` : "";
			ctx.ui.notify(
				`Fallback ${providerId}: "${activeAccount}" hit ${classification.label}, and all other accounts are in cooldown or excluded.${waitHint}`,
				"warning",
			);
			return;
		}

		rt.pendingFallbacks.set(providerId, {
			from: activeAccount,
			to: replacement,
			reason: classification.label,
			createdAt: Date.now(),
		});

		ctx.ui.notify(
			`Fallback ${providerId}: "${activeAccount}" hit ${classification.label} (cooldown ${formatDuration(classification.cooldownMs)}). Switching to "${replacement}".`,
			"warning",
		);
	}

	pi.events.on(ACCOUNTS_SELECTION_COMMITTED_CHANNEL, (raw: unknown) => {
		if (!raw || typeof raw !== "object") return;
		const event = raw as Partial<SelectionCommittedEvent>;
		if (!event.session || typeof event.session !== "object" || typeof event.providerId !== "string") return;

		const rt = runtimeFor(event.session);
		if ((rt.internalActivations.get(event.providerId) ?? 0) > 0) return;

		rt.pendingFallbacks.delete(event.providerId);
		rt.manualSwitchProviders.add(event.providerId);
	});

	// Proactively switch away from a cooled-down account while Pi is idle (avoids pi-accounts aborting the first run).
	pi.on("session_start", (_event, ctx) => {
		const providerId = ctx.model?.provider;
		const modelId = ctx.model?.id;
		if (!providerId) return;
		queueMicrotask(() => {
			void switchAwayFromCooldownIfIdle(ctx, providerId, modelId);
		});
	});

	pi.on("model_select", async (event, ctx) => {
		const model = (event as { model?: { provider?: string; id?: string } }).model;
		const providerId = model?.provider ?? ctx.model?.provider;
		const modelId = model?.id ?? ctx.model?.id;
		if (!providerId) return;
		if (typeof ctx.isIdle === "function" && !ctx.isIdle()) return;
		await switchAwayFromCooldownIfIdle(ctx, providerId, modelId);
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (process.env.PI_ACCOUNT !== undefined) return;
		const providerId = ctx.model?.provider;
		const modelId = ctx.model?.id;
		if (!providerId || !modelId) return;

		store.syncFromDisk();
		const rt = runtimeFor(ctx.sessionManager);
		rt.abortedBySelfSwitch.delete(providerId);
		if ((event as { messageType?: string }).messageType === "user") {
			rt.autoRetriesThisPrompt.delete(providerId);
		}

		const providerCfg = store.provider(providerId);
		const pruned = pruneExpiredHealth(providerCfg);
		if (pruned) store.save();
		updateStatusBar(ctx, providerId);
		if (!providerCfg.enabled) return;

		const topo = await providerTopology(providerId).catch(() => undefined);
		if (!topo || topo.accounts.length === 0) return;

		const activeAccount = resolveCurrentAccount(ctx, providerId, topo);
		if (syncProviderAccounts(providerCfg, availableAccountNames(topo), activeAccount)) {
			store.save();
		}

		if (rt.manualSwitchProviders.has(providerId)) {
			rt.manualSwitchProviders.delete(providerId);
			rt.pendingFallbacks.delete(providerId);
			if (activeAccount && markAccountHealthy(providerCfg, activeAccount)) {
				store.save({ skipMerge: true });
			}
			updateStatusBar(ctx, providerId);
			return;
		}

		if (await applyPendingFallbackIfNeeded(ctx, providerId, modelId, { signal: ctx.signal })) {
			rt.abortedBySelfSwitch.add(providerId);
			updateStatusBar(ctx, providerId);
			return;
		}

		if (activeAccount && isAccountInCooldown(providerCfg, activeAccount)) {
			const remaining = remainingCooldownMs(providerCfg, activeAccount);
			const { account: activated } = await activateNextHealthy(
				ctx,
				providerId,
				modelId,
				activeAccount,
				undefined,
				ctx.signal,
			);
			if (activated) {
				// pi-accounts may abort this run to clear continuation state from the previous account;
				// mark it so agent_settled automatically retries on the newly activated account.
				rt.abortedBySelfSwitch.add(providerId);
				ctx.ui.notify(
					`Fallback ${providerId}: "${activeAccount}" is still in cooldown (${formatDuration(remaining)}); using "${activated}".`,
					"info",
				);
			} else {
				const soonest = soonestCooldownMs(providerCfg);
				const hint = soonest ? ` Soonest clears in ${formatDuration(soonest)}.` : "";
				ctx.ui.notify(
					`Fallback ${providerId}: all eligible accounts are currently in cooldown.${hint} Use /fallback-account reset or /accounts to override.`,
					"warning",
				);
			}
			updateStatusBar(ctx, providerId);
		}
	});

	pi.on("after_provider_response", async (event, ctx) => {
		const providerId = ctx.model?.provider;
		if (!providerId) return;
		const providerCfg = store.provider(providerId);
		if (!providerCfg.enabled) return;

		const status = typeof event.status === "number" ? event.status : 0;
		if (status >= 200 && status < 300) {
			const topo = await providerTopology(providerId).catch(() => undefined);
			const activeAccount = resolveCurrentAccount(ctx, providerId, topo);
			if (activeAccount && markAccountHealthy(providerCfg, activeAccount)) {
				store.save({ skipMerge: true });
				updateStatusBar(ctx, providerId);
			}
			return;
		}

		await handleFailure(ctx, providerId, (consecutiveFailures) =>
			classifyHttpFailure(status, event.headers, consecutiveFailures),
		);
	});

	pi.on("message_end", async (event, ctx) => {
		const providerId = ctx.model?.provider;
		if (!providerId) return;
		const providerCfg = store.provider(providerId);
		if (!providerCfg.enabled) return;

		const message = (event as { message?: { role?: string; stopReason?: string; errorMessage?: string } }).message;
		if (!message || message.role !== "assistant") return;

		if (message.stopReason === "error") {
			await handleFailure(ctx, providerId, (consecutiveFailures) =>
				classifyErrorMessage(message.errorMessage, consecutiveFailures),
			);
			return;
		}

		if (message.stopReason && message.stopReason !== "aborted") {
			const topo = await providerTopology(providerId).catch(() => undefined);
			const activeAccount = resolveCurrentAccount(ctx, providerId, topo);
			if (activeAccount && markAccountHealthy(providerCfg, activeAccount)) {
				store.save({ skipMerge: true });
				updateStatusBar(ctx, providerId);
			}
		}
	});

	// Apply pending fallback and trigger auto-retry once the failed run has fully settled (idle boundary).
	// Do NOT pass the ended turn's ctx.signal because it may already be aborted.
	pi.on("agent_settled", async (event, ctx) => {
		const providerId = ctx.model?.provider;
		const modelId = ctx.model?.id;
		if (!providerId) return;
		const aborted = Boolean((event as { aborted?: boolean }).aborted);
		const rt = runtimeFor(ctx.sessionManager);
		const wasSelfSwitchAbort = rt.abortedBySelfSwitch.delete(providerId);

		const switched = await applyPendingFallbackIfNeeded(ctx, providerId, modelId, {
			triggerAutoRetry: !aborted,
		});

		// If pi-accounts aborted the run solely because we switched away from a cooled-down account
		// during before_agent_start, automatically retry on the newly activated account.
		if (!switched && aborted && wasSelfSwitchAbort) {
			const topo = await providerTopology(providerId).catch(() => undefined);
			const activeAccount = resolveCurrentAccount(ctx, providerId, topo);
			triggerAutoRetryIfAllowed(ctx, providerId, activeAccount);
		}
		updateStatusBar(ctx, providerId);
	});

	pi.registerCommand("fallback-account", {
		description: "Configure automatic account fallback for overload, rate limits, and quota exhaustion",
		handler: async (args, ctx) => {
			store.syncFromDisk();
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			const command = tokens[0]?.toLowerCase() ?? "status";
			const rest = tokens.slice(1);

			if (command === "help") {
				ctx.ui.notify(usage(), "info");
				return;
			}

			const topology = await fetchTopology(pi);

			if (command === "providers") {
				const lines = topology.providers.map((item) => {
					const cfg = store.config.providers[item.providerId];
					const status = cfg?.enabled ? "ON" : "OFF";
					const list = item.accounts.map((a) => a.name).join(", ") || "no accounts";
					return `${item.providerId} [${status}]: ${list}`;
				});
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			const providerId = ctx.model?.provider;
			if (!providerId) {
				ctx.ui.notify("Select a Pi model first.", "warning");
				return;
			}

			const topo = topology.providers.find((item) => item.providerId === providerId);
			if (!topo) {
				ctx.ui.notify(`Provider "${providerId}" is not managed by @narumitw/pi-accounts.`, "warning");
				return;
			}

			const providerCfg = store.provider(providerId);
			const activeAccount = resolveCurrentAccount(ctx, providerId, topo);
			const availableNames = availableAccountNames(topo);
			if (syncProviderAccounts(providerCfg, availableNames, activeAccount) || pruneExpiredHealth(providerCfg)) {
				store.save();
			}

			if (command === "status") {
				const now = Date.now();
				const activeOrder = providerCfg.order.filter((name) => !isAccountExcluded(providerCfg, name));
				const excludedAccounts = providerCfg.order.filter((name) => isAccountExcluded(providerCfg, name));
				const cooldowns = providerCfg.order
					.map((name) => {
						const rem = remainingCooldownMs(providerCfg, name, now);
						if (rem <= 0) return undefined;
						const reason = providerCfg.health[name]?.lastReason ?? "cooldown";
						return `${name} (${reason}, ${formatDuration(rem)})`;
					})
					.filter(Boolean);
				const envWarning =
					process.env.PI_ACCOUNT !== undefined
						? ["Warning: PI_ACCOUNT is set; automatic fallback is paused until PI_ACCOUNT is unset."]
						: [];
				ctx.ui.notify(
					[
						`Provider: ${providerId}`,
						`Auto fallback: ${providerCfg.enabled ? "ON" : "OFF"}`,
						`Auto retry: ${providerCfg.autoRetry ? "ON" : "OFF"}`,
						`Active session account (/accounts): ${activeAccount === DEFAULT_ACCOUNT_ID ? "default (Pi built-in)" : activeAccount}`,
						`Active order: ${activeOrder.join(" → ") || "none"}`,
						`Exclude patterns: ${providerCfg.excludePatterns.join(", ") || "none"}`,
						`Excluded accounts: ${excludedAccounts.join(", ") || "none"}`,
						`Cooldowns: ${cooldowns.join(", ") || "none"}`,
						...envWarning,
					].join("\n"),
					"info",
				);
				return;
			}

			if (command === "auto-retry" && (rest[0] === "on" || rest[0] === "off")) {
				providerCfg.autoRetry = rest[0] === "on";
				store.save();
				ctx.ui.notify(`Auto retry for ${providerId} is ${providerCfg.autoRetry ? "ON" : "OFF"}.`, "info");
				return;
			}

			if (command === "next") {
				if (process.env.PI_ACCOUNT !== undefined) {
					ctx.ui.notify("PI_ACCOUNT is set; unset it and restart Pi before switching accounts.", "warning");
					return;
				}
				const target = pickNextFallbackAccount(providerCfg, activeAccount);
				if (!target) {
					const soonest = soonestCooldownMs(providerCfg);
					const hint = soonest ? ` Soonest cooldown clears in ${formatDuration(soonest)}.` : "";
					ctx.ui.notify(`No other healthy account available for ${providerId}.${hint}`, "warning");
					return;
				}
				const { account: activated, lastError } = await activateNextHealthy(
					ctx,
					providerId,
					ctx.model?.id,
					activeAccount,
					target,
				);
				if (!activated) {
					ctx.ui.notify(`Failed to switch to next account${lastError ? ` (${lastError})` : ""}.`, "error");
					return;
				}
				runtimeFor(ctx.sessionManager).manualSwitchProviders.delete(providerId);
				updateStatusBar(ctx, providerId);
				ctx.ui.notify(`Switched ${providerId} from "${activeAccount}" to "${activated}".`, "info");
				return;
			}

			if (command === "on" || command === "off") {
				const eligibleCount = providerCfg.order.filter((name) => !isAccountExcluded(providerCfg, name)).length;
				if (command === "on" && eligibleCount < 2) {
					ctx.ui.notify(
						`Provider "${providerId}" only has ${eligibleCount} eligible account(s). Ensure at least 2 accounts are not excluded.`,
						"warning",
					);
				}
				providerCfg.enabled = command === "on";
				store.save();
				updateStatusBar(ctx, providerId);
				const activeOrder = providerCfg.order.filter((name) => !isAccountExcluded(providerCfg, name));
				ctx.ui.notify(
					providerCfg.enabled
						? `Auto fallback for ${providerId} is ON. Active order: ${activeOrder.join(" → ") || "(empty)"}.`
						: `Auto fallback for ${providerId} is OFF.`,
					"info",
				);
				return;
			}

			if (command === "order") {
				if (rest.length === 0) {
					ctx.ui.notify(
						`Current order (${providerId}): ${providerCfg.order.join(" → ") || "(empty)"}\nUsage: /fallback-account order <acc1> <acc2> ...`,
						"info",
					);
					return;
				}
				const result = applyCustomOrder(providerCfg, availableNames, rest);
				if (!result.ok) {
					ctx.ui.notify(`Account(s) not found for ${providerId}: ${result.unknown.join(", ")}`, "error");
					return;
				}
				store.save();
				ctx.ui.notify(`Fallback order (${providerId}): ${result.order.join(" → ")}`, "info");
				return;
			}

			if ((command === "enable" || command === "disable") && rest.length > 0) {
				const target = rest.join(" ");
				if (target.includes("*")) {
					if (command === "disable") {
						if (!providerCfg.excludePatterns.includes(target)) {
							providerCfg.excludePatterns.push(target);
						}
						store.save();
						const matched = providerCfg.order.filter((name) => isAccountExcluded(providerCfg, name));
						ctx.ui.notify(
							`Excluded pattern "${target}" for ${providerId}. Excluded accounts: ${matched.join(", ") || "none"}.`,
							"info",
						);
					} else {
						providerCfg.excludePatterns = providerCfg.excludePatterns.filter((p) => p !== target);
						store.save();
						ctx.ui.notify(`Removed exclude pattern "${target}" for ${providerId}.`, "info");
					}
					return;
				}
				if (!availableNames.includes(target)) {
					ctx.ui.notify(`Account "${target}" not found for ${providerId}.`, "error");
					return;
				}
				if (command === "enable") {
					if (!providerCfg.order.includes(target)) providerCfg.order.push(target);
					providerCfg.disabledAccounts = providerCfg.disabledAccounts.filter((name) => name !== target);
					markAccountHealthy(providerCfg, target);
					store.save();
					const stillExcluded = isAccountExcluded(providerCfg, target);
					ctx.ui.notify(
						stillExcluded
							? `Removed "${target}" from disabled list, but it still matches an exclude pattern (${providerCfg.excludePatterns.join(", ")}).`
							: `Enabled "${target}" at position ${providerCfg.order.indexOf(target) + 1}.`,
						stillExcluded ? "warning" : "info",
					);
				} else {
					if (!providerCfg.disabledAccounts.includes(target)) providerCfg.disabledAccounts.push(target);
					store.save();
					ctx.ui.notify(`Excluded "${target}" from automatic fallback (order position preserved).`, "info");
				}
				return;
			}

			if (command === "reset") {
				const target = rest.join(" ");
				if (target) {
					if (!availableNames.includes(target)) {
						ctx.ui.notify(`Account "${target}" not found for ${providerId}.`, "error");
						return;
					}
					markAccountHealthy(providerCfg, target);
					store.save({ skipMerge: true });
					updateStatusBar(ctx, providerId);
					ctx.ui.notify(`Reset cooldown for "${target}" (${providerId}).`, "info");
				} else {
					providerCfg.health = {};
					store.save({ skipMerge: true });
					updateStatusBar(ctx, providerId);
					ctx.ui.notify(`Reset all cooldowns for ${providerId}.`, "info");
				}
				return;
			}

			ctx.ui.notify(usage(), "warning");
		},
	});
}
