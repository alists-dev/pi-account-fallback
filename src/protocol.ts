import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const ACCOUNTS_TOPOLOGY_CHANNEL = "accounts:topology:v1";
export const ACCOUNTS_ACTIVATION_CHANNEL = "accounts:activation:v1";
export const ACCOUNTS_SELECTION_COMMITTED_CHANNEL = "accounts:selection-committed:v1";
export const DEFAULT_ACCOUNT_ID = "default";
const ACCOUNT_SELECTION_ENTRY_TYPE = "pi-accounts-selection";

export type AccountTopologyEntry = { name: string; kind: "oauth" | "api-key" };
export type ProviderTopology = {
	providerId: string;
	displayName: string;
	accounts: AccountTopologyEntry[];
	defaultAccount?: string;
};
export type AccountTopology = { providers: ProviderTopology[] };

export type AccountActivationResult =
	| { status: "active"; providerId: string; accountName: string }
	| { status: "inactive"; providerId: string; accountName: null }
	| { status: "error"; providerId: string; accountName: string | null; code: string };

export type SelectionCommittedEvent = {
	session: object;
	sessionId: string;
	providerId: string;
};

export type SessionSelectionLookup =
	| { found: true; account: string | null }
	| { found: false };

/**
 * Read the authoritative session selection written by `@narumitw/pi-accounts`.
 * Matches `sessionId` so forked/cloned sessions never inherit parent entries.
 */
export function readSessionAccountSelection(
	sessionManager: ExtensionContext["sessionManager"],
	providerId: string,
): SessionSelectionLookup {
	const manager = sessionManager as {
		getSessionId?: () => string;
		getEntries?: () => Array<{ type?: string; customType?: string; data?: Record<string, unknown> }>;
		getBranch?: () => Array<{ type?: string; customType?: string; data?: Record<string, unknown> }>;
	};
	const sessionId = typeof manager.getSessionId === "function" ? manager.getSessionId() : undefined;
	const entries =
		typeof manager.getEntries === "function"
			? manager.getEntries()
			: typeof manager.getBranch === "function"
				? manager.getBranch()
				: [];

	for (let i = entries.length - 1; i >= 0; i -= 1) {
		const entry = entries[i];
		if (entry?.type !== "custom" || entry.customType !== ACCOUNT_SELECTION_ENTRY_TYPE) continue;
		const data = entry.data;
		if (!data || typeof data !== "object") continue;
		if (sessionId && data.sessionId !== sessionId) continue;
		const providers = data.providers as Record<string, unknown> | undefined;
		if (!providers || typeof providers !== "object" || !Object.hasOwn(providers, providerId)) {
			return { found: false };
		}
		const selected = providers[providerId];
		if (selected === null) return { found: true, account: null };
		if (typeof selected === "string" && selected) return { found: true, account: selected };
		return { found: false };
	}

	return { found: false };
}

export function fetchTopology(pi: ExtensionAPI, timeoutMs = 2_000): Promise<AccountTopology> {
	return new Promise((resolve, reject) => {
		let settled = false;
		const timeout = setTimeout(() => {
			if (settled) return;
			settled = true;
			reject(new Error("pi-accounts did not respond within 2 seconds. Make sure @narumitw/pi-accounts is active."));
		}, timeoutMs);

		try {
			pi.events.emit(ACCOUNTS_TOPOLOGY_CHANNEL, {
				reply(value: AccountTopology) {
					if (settled) return;
					settled = true;
					clearTimeout(timeout);
					resolve(value);
				},
			});
		} catch (error) {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			reject(error);
		}
	});
}

export function activateAccount(
	pi: ExtensionAPI,
	session: object,
	providerId: string,
	accountName: string | null,
	modelId?: string,
	signal?: AbortSignal,
	timeoutMs = 15_000,
): Promise<AccountActivationResult> {
	const targetAccount = accountName === DEFAULT_ACCOUNT_ID ? null : accountName;
	const displayName = targetAccount ?? DEFAULT_ACCOUNT_ID;
	return new Promise((resolve, reject) => {
		let settled = false;
		const controller = new AbortController();
		const onAbort = () => controller.abort(signal?.reason);
		if (signal?.aborted) {
			controller.abort(signal.reason);
		} else {
			signal?.addEventListener("abort", onAbort, { once: true });
		}

		const cleanup = () => {
			clearTimeout(timeout);
			signal?.removeEventListener("abort", onAbort);
		};

		const timeout = setTimeout(() => {
			if (settled) return;
			settled = true;
			controller.abort();
			cleanup();
			reject(new Error(`Activating account "${displayName}" timed out after ${timeoutMs / 1_000}s.`));
		}, timeoutMs);

		try {
			pi.events.emit(ACCOUNTS_ACTIVATION_CHANNEL, {
				session,
				provider: providerId,
				account: targetAccount,
				...(targetAccount !== null && modelId ? { model: modelId } : {}),
				signal: controller.signal,
				reply(result: AccountActivationResult) {
					if (settled) return;
					settled = true;
					cleanup();
					resolve(result);
				},
			});
		} catch (error) {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error);
		}
	});
}
