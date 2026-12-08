import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { classifyErrorMessage, classifyHttpFailure, parseErrorMessageRetryMs, parseRetryAfterMs } from "../src/classifier.ts";
import {
	applyCustomOrder,
	isAccountInCooldown,
	markAccountHealthy,
	pickNextFallbackAccount,
	pruneExpiredHealth,
	recordAccountFailure,
	STALE_BACKOFF_DECAY_MS,
	syncProviderAccounts,
} from "../src/router.ts";
import { emptyProviderConfig, FallbackStore } from "../src/store.ts";

test("parseRetryAfterMs handles case-insensitive Retry-After and reset duration headers", () => {
	const now = 1_700_000_000_000;
	assert.equal(parseRetryAfterMs({ "Retry-After": "90" }, now), 90_000);
	assert.equal(parseRetryAfterMs({ "retry-after": "120" }, now), 120_000);
	assert.equal(parseRetryAfterMs({ "X-RateLimit-Reset-Requests": "2m30s" }, now), 150_000);
	assert.equal(parseRetryAfterMs({}, now), undefined);
});

test("classifyHttpFailure classifies 429, 5xx/529, 402 and ignores 2xx/400/401", () => {
	assert.equal(classifyHttpFailure(200, {}, 1), undefined);
	assert.equal(classifyHttpFailure(400, {}, 1), undefined);
	assert.equal(classifyHttpFailure(401, {}, 1), undefined);

	const rl1 = classifyHttpFailure(429, {}, 1);
	const rl2 = classifyHttpFailure(429, {}, 2);
	assert.equal(rl1?.reason, "rate_limit");
	assert.ok((rl2?.cooldownMs ?? 0) > (rl1?.cooldownMs ?? 0), "progressive backoff should increase");

	const overload = classifyHttpFailure(529, {}, 1);
	assert.equal(overload?.reason, "overload");
	assert.equal(overload?.cooldownMs, 60_000);

	const quota = classifyHttpFailure(402, {}, 1);
	assert.equal(quota?.reason, "quota_exhausted");
	assert.equal(quota?.cooldownMs, 30 * 60_000);
});

test("classifyErrorMessage detects quota, rate limit, overload, and Try again in hints", () => {
	assert.equal(classifyErrorMessage("You exceeded your current quota (insufficient_quota)", 1)?.reason, "quota_exhausted");
	assert.equal(classifyErrorMessage("5-hour limit reached for this account", 1)?.reason, "quota_exhausted");
	assert.equal(classifyErrorMessage("HTTP 429 Too Many Requests", 1)?.reason, "rate_limit");
	assert.equal(classifyErrorMessage("Anthropic API is temporarily overloaded (529)", 1)?.reason, "overload");
	assert.equal(classifyErrorMessage("Invalid parameter: max_tokens", 1), undefined);

	const chatgptLimit = classifyErrorMessage("You have hit your ChatGPT usage limit (plus plan). Try again in ~233 min.", 1);
	assert.equal(chatgptLimit?.reason, "quota_exhausted");
	assert.equal(chatgptLimit?.cooldownMs, 233 * 60_000);
	assert.equal(parseErrorMessageRetryMs("Try again in 2 hours"), 2 * 60 * 60_000);
});

test("pickNextFallbackAccount rotates circularly and skips cooldown/disabled accounts", () => {
	const cfg = emptyProviderConfig();
	cfg.enabled = true;
	cfg.order = ["acc1", "acc2", "acc3", "acc4"];
	cfg.disabledAccounts = ["acc3"];
	const now = 10_000;

	// From acc1 -> acc2
	assert.equal(pickNextFallbackAccount(cfg, "acc1", now), "acc2");
	// From acc2 -> skips disabled acc3 -> acc4
	assert.equal(pickNextFallbackAccount(cfg, "acc2", now), "acc4");
	// Put acc1 in cooldown; from acc4 -> wraps around -> skips acc1 -> acc2
	cfg.health.acc1 = { cooldownUntil: now + 60_000, consecutiveFailures: 1 };
	assert.equal(pickNextFallbackAccount(cfg, "acc4", now), "acc2");
	// After acc1 cooldown expires; from acc4 -> acc1
	assert.equal(pickNextFallbackAccount(cfg, "acc4", now + 60_001), "acc1");
});

test("recordAccountFailure deduplicates rapid events and upgrades cooldown when message_end gives longer hint", () => {
	const cfg = emptyProviderConfig();
	const now = 50_000;
	const first = recordAccountFailure(cfg, "acc1", (n) => classifyHttpFailure(429, {}, n, now), now);
	assert.equal(first.applied, true);
	assert.equal(cfg.health.acc1?.consecutiveFailures, 1);

	const dup = recordAccountFailure(cfg, "acc1", (n) => classifyErrorMessage("429 rate limit", n), now + 1_000);
	assert.equal(dup.applied, false);
	assert.equal(cfg.health.acc1?.consecutiveFailures, 1);

	// message_end arrives 1.5s later with "usage limit ... Try again in ~233 min" -> upgrades cooldown without double counting
	const upgraded = recordAccountFailure(
		cfg,
		"acc1",
		(n) => classifyErrorMessage("You have hit your ChatGPT usage limit. Try again in ~233 min.", n),
		now + 1_500,
	);
	assert.equal(upgraded.applied, false);
	assert.equal(upgraded.upgraded, true);
	assert.equal(cfg.health.acc1?.consecutiveFailures, 1);
	assert.equal(cfg.health.acc1?.lastReason, "quota_exhausted");
	assert.equal(cfg.health.acc1?.cooldownUntil, now + 1_500 + 233 * 60_000);

	assert.equal(isAccountInCooldown(cfg, "acc1", now + 2_000), true);
	assert.equal(markAccountHealthy(cfg, "acc1"), true);
	assert.equal(isAccountInCooldown(cfg, "acc1", now + 2_000), false);
});

test("applyCustomOrder and syncProviderAccounts preserve valid accounts cleanly", () => {
	const cfg = emptyProviderConfig();
	syncProviderAccounts(cfg, ["a", "b", "c", "d"], "b");
	assert.deepEqual(cfg.order, ["b", "a", "c", "d"]);

	const bad = applyCustomOrder(cfg, ["a", "b", "c", "d"], ["z"]);
	assert.equal(bad.ok, false);

	const good = applyCustomOrder(cfg, ["a", "b", "c", "d"], ["d", "c"]);
	assert.equal(good.ok, true);
	if (good.ok) assert.deepEqual(good.order, ["d", "c", "b", "a"]);

	// Sync when "b" is deleted and "e" is added
	syncProviderAccounts(cfg, ["a", "c", "d", "e"]);
	assert.deepEqual(cfg.order, ["d", "c", "a", "e"]);
});

test("FallbackStore migrates legacy pi-accounts-round-robin.json on first load", () => {
	const dir = mkdtempSync(join(tmpdir(), "fallback-account-test-"));
	try {
		writeFileSync(
			join(dir, "pi-accounts-round-robin.json"),
			JSON.stringify({
				activeProvider: "openai-codex",
				providers: {
					"openai-codex": {
						roundRobin: true,
						order: ["accA", "accB"],
						disabledAccounts: ["accB"],
						cooldownUntil: {},
					},
				},
			}),
		);

		const store = new FallbackStore(dir);
		const cfg = store.provider("openai-codex");
		assert.equal(cfg.enabled, true);
		assert.deepEqual(cfg.order, ["accA", "accB"]);
		assert.deepEqual(cfg.disabledAccounts, ["accB"]);

		const saved = JSON.parse(readFileSync(join(dir, "fallback-account.json"), "utf8"));
		assert.equal(saved.version, 1);
		assert.deepEqual(saved.providers["openai-codex"].order, ["accA", "accB"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

import { registerFallbackAccount } from "../src/extension.ts";

function createHarness(initialAccounts = ["acc1", "acc2", "acc3"]) {
	const dir = mkdtempSync(join(tmpdir(), "fallback-e2e-"));
	const store = new FallbackStore(dir);
	const hooks = new Map();
	const eventListeners = new Map();
	const commands = new Map();
	const notifications = [];
	const activations = [];
	const sentMessages = [];
	const statuses = [];

	let activeSelection = initialAccounts[0];
	const sessionEntries = [
		{
			type: "custom",
			customType: "pi-accounts-selection",
			data: { version: 1, sessionId: "sess-1", providers: { "openai-codex": activeSelection } },
		},
	];

	const sessionManager = {
		getSessionId: () => "sess-1",
		getEntries: () => sessionEntries,
		getBranch: () => sessionEntries,
	};

	const ctx = {
		sessionManager,
		model: { provider: "openai-codex", id: "gpt-5.6-luna" },
		ui: {
			notify(msg, level) {
				notifications.push({ msg, level });
			},
			setStatus(key, value) {
				statuses.push({ key, value });
			},
		},
	};

	const pi = {
		on(name, handler) {
			hooks.set(name, handler);
		},
		registerCommand(name, def) {
			commands.set(name, def);
		},
		sendMessage(message, options) {
			sentMessages.push({ message, options });
		},
		events: {
			on(channel, fn) {
				const list = eventListeners.get(channel) ?? [];
				list.push(fn);
				eventListeners.set(channel, list);
			},
			emit(channel, payload) {
				if (channel === "accounts:topology:v1") {
					queueMicrotask(() =>
						payload.reply({
							providers: [
								{
									providerId: "openai-codex",
									displayName: "OpenAI Codex",
									accounts: initialAccounts.map((name) => ({ name, kind: "oauth" })),
									defaultAccount: initialAccounts[0],
								},
							],
						}),
					);
					return;
				}
				if (channel === "accounts:activation:v1") {
					activations.push(payload.account === null ? "default" : payload.account);
					activeSelection = payload.account === null ? "default" : payload.account;
					sessionEntries.push({
						type: "custom",
						customType: "pi-accounts-selection",
						data: { version: 1, sessionId: "sess-1", providers: { "openai-codex": payload.account } },
					});
					// Simulate pi-accounts emitting selection-committed during activation
					for (const fn of eventListeners.get("accounts:selection-committed:v1") ?? []) {
						fn({ session: sessionManager, sessionId: "sess-1", providerId: payload.provider });
					}
					queueMicrotask(() =>
						payload.reply(
							payload.account === null
								? { status: "inactive", providerId: payload.provider, accountName: null }
								: { status: "active", providerId: payload.provider, accountName: payload.account },
						),
					);
					return;
				}
				for (const fn of eventListeners.get(channel) ?? []) fn(payload);
			},
		},
	};

	function manualSwitch(accountName) {
		activeSelection = accountName;
		sessionEntries.push({
			type: "custom",
			customType: "pi-accounts-selection",
			data: { version: 1, sessionId: "sess-1", providers: { "openai-codex": activeSelection } },
		});
		pi.events.emit("accounts:selection-committed:v1", {
			session: sessionManager,
			sessionId: "sess-1",
			providerId: "openai-codex",
		});
	}

	registerFallbackAccount(pi, store);

	return {
		dir,
		store,
		hooks,
		commands,
		notifications,
		activations,
		sentMessages,
		statuses,
		ctx,
		manualSwitch,
		getActive: () => activeSelection,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

test("e2e: automatic fallback on 429 switches & auto-retries on agent_settled (even if ctx.signal aborted) without conflicting with manual /accounts switch", async () => {
	const h = createHarness(["acc1", "acc2", "acc3"]);
	try {
		const cmd = h.commands.get("fallback-account");
		await cmd.handler("on", h.ctx);
		assert.equal(h.store.provider("openai-codex").enabled, true);

		// Healthy run: before_agent_start does NOT trigger any unnecessary activation
		await h.hooks.get("before_agent_start")({ messageType: "user" }, h.ctx);
		assert.deepEqual(h.activations, []);

		// Simulate aborted ctx.signal from a failed turn
		const abortedController = new AbortController();
		abortedController.abort();
		h.ctx.signal = abortedController.signal;

		// acc1 hits 429 -> schedules fallback to acc2, activates & auto-retries on agent_settled
		await h.hooks.get("after_provider_response")({ status: 429, headers: {} }, h.ctx);
		assert.equal(h.getActive(), "acc1", "should not switch mid-run");
		await h.hooks.get("agent_settled")({ aborted: false }, h.ctx);
		assert.equal(h.getActive(), "acc2", "should switch to acc2 on agent_settled");
		assert.deepEqual(h.activations, ["acc2"]);
		assert.equal(h.sentMessages.length, 1, "should automatically trigger a retry turn");
		assert.equal(h.sentMessages[0].options?.triggerTurn, true);
		assert.equal(h.sentMessages[0].message?.display, false);

		// User manually switches back to acc1 via /accounts (even though acc1 is still in cooldown!)
		h.ctx.signal = undefined;
		h.manualSwitch("acc1");
		assert.equal(h.getActive(), "acc1");

		// Next turn starts: before_agent_start MUST honor manual switch and clear cooldown, NOT override to acc2
		await h.hooks.get("before_agent_start")({ messageType: "user" }, h.ctx);
		assert.equal(h.getActive(), "acc1");
		assert.deepEqual(h.activations, ["acc2"]);

		// If acc1 fails AGAIN with quota exhausted, fallback kicks in again to acc2
		await h.hooks.get("message_end")(
			{ message: { role: "assistant", stopReason: "error", errorMessage: "usage limit reached" } },
			h.ctx,
		);
		await h.hooks.get("agent_settled")({ aborted: false }, h.ctx);
		assert.equal(h.getActive(), "acc2");
		assert.deepEqual(h.activations, ["acc2", "acc2"]);
		assert.equal(h.sentMessages.length, 2);
	} finally {
		h.cleanup();
	}
});

test("e2e: manual switch during pending fallback cancels automatic switch", async () => {
	const h = createHarness(["acc1", "acc2", "acc3"]);
	try {
		await h.commands.get("fallback-account").handler("on", h.ctx);
		await h.hooks.get("after_provider_response")({ status: 529, headers: {} }, h.ctx);
		// User manually picks acc3 before agent_settled runs
		h.manualSwitch("acc3");
		await h.hooks.get("agent_settled")({ aborted: false }, h.ctx);
		assert.equal(h.getActive(), "acc3", "manual switch to acc3 must not be overwritten by pending fallback to acc2");
		assert.deepEqual(h.activations, []);
		assert.equal(h.sentMessages.length, 0);
	} finally {
		h.cleanup();
	}
});

test("e2e: /fallback-account order updates fallback priority", async () => {
	const h = createHarness(["acc1", "acc2", "acc3"]);
	try {
		await h.commands.get("fallback-account").handler("order acc3 acc1 acc2 default", h.ctx);
		assert.deepEqual(h.store.provider("openai-codex").order, ["acc3", "acc1", "acc2", "default"]);
	} finally {
		h.cleanup();
	}
});

test("e2e: wildcard exclude pattern (exp-*) and fallback to default Pi built-in login", async () => {
	const h = createHarness(["act-1", "exp-old1", "exp-old2", "act-2"]);
	try {
		const cmd = h.commands.get("fallback-account");
		await cmd.handler("on", h.ctx);
		await cmd.handler("disable exp-*", h.ctx);

		// act-1 hits 429 -> skips exp-old1 & exp-old2 -> switches to act-2
		await h.hooks.get("after_provider_response")({ status: 429, headers: {} }, h.ctx);
		await h.hooks.get("agent_settled")({ aborted: false }, h.ctx);
		assert.equal(h.getActive(), "act-2");

		// act-2 hits 429 -> falls back to "default" (Pi built-in login via account: null)
		await h.hooks.get("after_provider_response")({ status: 429, headers: {} }, h.ctx);
		await h.hooks.get("agent_settled")({ aborted: false }, h.ctx);
		assert.equal(h.getActive(), "default");
		assert.deepEqual(h.activations, ["act-2", "default"]);
	} finally {
		h.cleanup();
	}
});

test("e2e: user abort (Escape) switches account without auto-retrying", async () => {
	const h = createHarness(["acc1", "acc2"]);
	try {
		await h.commands.get("fallback-account").handler("on", h.ctx);
		await h.hooks.get("after_provider_response")({ status: 429, headers: {} }, h.ctx);
		await h.hooks.get("agent_settled")({ aborted: true }, h.ctx);
		assert.equal(h.getActive(), "acc2");
		assert.equal(h.sentMessages.length, 0, "must not auto-retry when user aborted");
	} finally {
		h.cleanup();
	}
});

test("e2e: session_start proactively switches away from cooled-down account while idle", async () => {
	const h = createHarness(["acc1", "acc2"]);
	try {
		const cfg = h.store.provider("openai-codex");
		cfg.enabled = true;
		cfg.order = ["acc1", "acc2", "default"];
		cfg.health.acc1 = { cooldownUntil: Date.now() + 60_000, consecutiveFailures: 1, lastReason: "rate_limit" };
		h.store.save();

		h.hooks.get("session_start")({}, h.ctx);
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(h.getActive(), "acc2", "should switch to acc2 on session_start while idle");
		assert.deepEqual(h.activations, ["acc2"]);
	} finally {
		h.cleanup();
	}
});

test("e2e: before_agent_start cooldown switch aborted by pi-accounts auto-retries on agent_settled", async () => {
	const h = createHarness(["acc1", "acc2"]);
	try {
		const cfg = h.store.provider("openai-codex");
		cfg.enabled = true;
		cfg.order = ["acc1", "acc2", "default"];
		cfg.health.acc1 = { cooldownUntil: Date.now() + 60_000, consecutiveFailures: 1, lastReason: "rate_limit" };
		h.store.save();

		// Switching during before_agent_start triggers pi-accounts ctx.abort() -> agent_settled({ aborted: true })
		await h.hooks.get("before_agent_start")({ messageType: "user" }, h.ctx);
		assert.equal(h.getActive(), "acc2");
		await h.hooks.get("agent_settled")({ aborted: true }, h.ctx);
		assert.equal(h.sentMessages.length, 1, "should auto-retry after self-switch abort");
		assert.equal(h.sentMessages[0].options?.triggerTurn, true);
	} finally {
		h.cleanup();
	}
});

test("pruneExpiredHealth decays stale failure counters after 1h post-cooldown while keeping active ones", () => {
	const cfg = emptyProviderConfig();
	const now = 10_000_000;
	cfg.health.active = { cooldownUntil: now + 60_000, consecutiveFailures: 2 };
	cfg.health.recentlyExpired = { cooldownUntil: now - 5 * 60_000, consecutiveFailures: 2 };
	cfg.health.stale = { cooldownUntil: now - STALE_BACKOFF_DECAY_MS - 1_000, consecutiveFailures: 4 };

	const changed = pruneExpiredHealth(cfg, now);
	assert.equal(changed, true);
	assert.ok(cfg.health.active, "active cooldown must remain");
	assert.ok(cfg.health.recentlyExpired, "recently expired cooldown within 1h remains for backoff continuity");
	assert.equal(cfg.health.stale, undefined, "stale health entry should be pruned");
});

test("FallbackStore syncFromDisk and save merge cooldowns across concurrent Pi sessions", async () => {
	const dir = mkdtempSync(join(tmpdir(), "fallback-sync-test-"));
	try {
		const storeA = new FallbackStore(dir);
		const storeB = new FallbackStore(dir);

		// Session A saves cooldown for acc1
		storeA.provider("openai-codex").enabled = true;
		storeA.provider("openai-codex").health.acc1 = {
			cooldownUntil: Date.now() + 120_000,
			consecutiveFailures: 1,
			lastReason: "rate_limit",
		};
		storeA.save();

		// Ensure filesystem mtime ticks forward
		await new Promise((r) => setTimeout(r, 15));

		// Session B saves cooldown for acc2 without having synced yet -> should merge acc1 from disk!
		storeB.provider("openai-codex").enabled = true;
		storeB.provider("openai-codex").health.acc2 = {
			cooldownUntil: Date.now() + 180_000,
			consecutiveFailures: 1,
			lastReason: "overload",
		};
		storeB.save();

		// Ensure filesystem mtime ticks forward
		await new Promise((r) => setTimeout(r, 15));

		// Session A reloads from disk -> sees BOTH acc1 and acc2 cooldowns
		assert.equal(storeA.syncFromDisk(), true);
		assert.ok(storeA.provider("openai-codex").health.acc1, "acc1 cooldown preserved via merge");
		assert.ok(storeA.provider("openai-codex").health.acc2, "acc2 cooldown synced from session B");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("e2e: /fallback-account next switches to next healthy account", async () => {
	const h = createHarness(["acc1", "acc2", "acc3"]);
	try {
		const cmd = h.commands.get("fallback-account");
		await cmd.handler("on", h.ctx);
		await cmd.handler("next", h.ctx);
		assert.equal(h.getActive(), "acc2");
		await cmd.handler("next", h.ctx);
		assert.equal(h.getActive(), "acc3");
	} finally {
		h.cleanup();
	}
});

test("e2e: status bar shows cooldown ratio and before_agent_start warns when all accounts are in cooldown", async () => {
	const h = createHarness(["acc1", "acc2"]);
	try {
		const cfg = h.store.provider("openai-codex");
		cfg.enabled = true;
		cfg.order = ["acc1", "acc2", "default"];
		cfg.disabledAccounts = ["default"];
		cfg.health.acc1 = { cooldownUntil: Date.now() + 120_000, consecutiveFailures: 1, lastReason: "rate_limit" };
		cfg.health.acc2 = { cooldownUntil: Date.now() + 240_000, consecutiveFailures: 1, lastReason: "rate_limit" };
		h.store.save();

		await h.hooks.get("before_agent_start")({ messageType: "user" }, h.ctx);
		const lastStatus = h.statuses[h.statuses.length - 1];
		assert.equal(lastStatus?.key, "fallback-account");
		assert.match(String(lastStatus?.value), /^fb: 0\/2 \(/);

		assert.ok(
			h.notifications.some((n) => n.level === "warning" && n.msg.includes("all eligible accounts are currently in cooldown")),
			"should warn user when all accounts are in cooldown",
		);

		// Reset clears cooldowns and clears status bar
		await h.commands.get("fallback-account").handler("reset", h.ctx);
		assert.equal(h.statuses[h.statuses.length - 1]?.value, undefined);
	} finally {
		h.cleanup();
	}
});
