# pi-account-fallback

Companion extension for [`@narumitw/pi-accounts`](https://www.npmjs.com/package/@narumitw/pi-accounts) that provides **automatic account fallback and retry** when the active account hits **overload**, **rate limits**, or **quota exhaustion** — without ever conflicting with manual switches via `/accounts`.

## Features

- **Smart failure classification & cooldowns**:
  - **Rate limit (`429`)**: Honors `Retry-After` and `x-ratelimit-reset-*` headers (case-insensitive), with progressive backoff (`2m → 5m → 15m → 30m → 60m`) when no header is present.
  - **Overload (`500`, `502`, `503`, `504`, `529`)**: Short progressive cooldown (`60s → 2m → 5m → 10m`).
  - **Quota / usage limit exhausted (`402` or mid-stream SSE errors such as `insufficient_quota`, `usage limit`, `5-hour limit`, `weekly limit`)**: Parses `"Try again in ~N min/hours/days"` hints from provider error messages, falling back to `30m → 60m → 2h`.
- **Automatic retry on fallback**:
  - Activates the replacement account on `agent_settled` (idle boundary, so an active run is never cancelled) and automatically retries the failed prompt via `pi.sendMessage(..., { triggerTurn: true })`.
  - Respects user aborts (`Escape`) and caps retries per prompt so it never enters an infinite loop when all accounts are exhausted.
  - Toggleable per provider with `/fallback-account auto-retry on|off`.
- **Zero conflict with manual `/accounts` switches**:
  - Always reads the authoritative session selection from `pi-accounts` (verified by `sessionId`).
  - Listens to `accounts:selection-committed:v1`: any manual switch from `/accounts` cancels pending fallbacks and clears cooldown on the manually chosen account.
  - Never overrides a healthy account on `before_agent_start`.
- **First-class `default` login & wildcard exclusions**:
  - Includes Pi's built-in `default` login as a fallback candidate (orderable or excludable via `disable default`).
  - Supports wildcard exclude patterns such as `/fallback-account disable exp-*` to automatically skip expired/retired accounts.
- **Multi-window sync & automatic backoff decay**:
  - Reloads and merges `~/.pi/agent/fallback-account.json` across concurrent Pi sessions so cooldowns are shared in real time without overwriting each other.
  - Automatically decays stale failure counters 1 hour after cooldown expiry.
  - Shows a compact status bar indicator (`fb: 3/4` or `fb: 0/4 (12m)`) only while accounts are in cooldown.
- **Zero runtime npm dependencies**: Runs directly in Pi's TypeScript runtime using only Node.js built-ins and `pi-accounts` in-process v1 protocols (`accounts:topology:v1`, `accounts:activation:v1`, `accounts:selection-committed:v1`).

## Prerequisites & Dependencies

1. **Pi Coding Agent** (`@earendil-works/pi-coding-agent`)
2. **Node.js** `>= 22.6` (for running unit tests via `--experimental-strip-types`)
3. **`@narumitw/pi-accounts`** (required peer extension):
   ```bash
   pi install npm:@narumitw/pi-accounts
   ```

## Installation

### Option 1: Install directly with Pi

```bash
pi install git:github.com/alists-dev/pi-account-fallback
```

### Option 2: Clone and symlink into `~/.pi/agent/extensions`

```bash
git clone git@github.com:alists-dev/pi-account-fallback.git ~/AgentExtensions/fallback-account
ln -s ~/AgentExtensions/fallback-account ~/.pi/agent/extensions/fallback-account
```

### Option 3: Try temporarily without installing

```bash
pi -e ./path/to/pi-account-fallback
```

After installing or updating, run `/reload` inside Pi (or restart Pi).

## Quick Start

1. Log in to two or more accounts via `/accounts`.
2. Select a model from the provider you want to protect (e.g. `openai-codex`).
3. Enable automatic fallback:
   ```text
   /fallback-account on
   ```
4. (Optional) Set your preferred fallback order and exclude retired accounts:
   ```text
   /fallback-account order main-account default backup-1 backup-2
   /fallback-account disable exp-*
   ```
5. Check status at any time:
   ```text
   /fallback-account status
   ```

## Commands

| Command | Description |
| --- | --- |
| `/fallback-account status` | Show fallback status, active account, effective order, exclude patterns, and cooldowns |
| `/fallback-account on \| off` | Enable or disable automatic fallback for the current model's provider |
| `/fallback-account auto-retry on \| off` | Enable or disable automatic retry after switching to a fallback account (default: `on`) |
| `/fallback-account next` | Immediately switch to the next healthy account in priority order |
| `/fallback-account order <a1> <a2> ...` | Set custom fallback priority order (may include `default` for Pi's built-in login) |
| `/fallback-account enable <name \| pattern>` | Re-enable a disabled account or remove a wildcard exclude pattern (e.g. `exp-*`) |
| `/fallback-account disable <name \| pattern>` | Exclude an account or wildcard pattern (e.g. `exp-*`, `default`) while preserving order |
| `/fallback-account reset [name]` | Clear cooldowns for all accounts or a specific account |
| `/fallback-account providers` | List all providers managed by `pi-accounts` and their fallback status |
| `/fallback-account help` | Display command reference |

## Configuration & Storage

- Non-secret fallback state (order, exclude patterns, cooldowns) is stored atomically with permission `0600` at:
  ```text
  ~/.pi/agent/fallback-account.json
  ```
- Credentials are never read or stored by this extension; they remain managed exclusively by `@narumitw/pi-accounts` in `~/.pi/agent/pi-accounts.json`.
- If `PI_ACCOUNT` is set in the environment, automatic fallback pauses automatically to respect the process-level override.
- Legacy configs from `~/.pi/agent/pi-accounts-round-robin.json` are migrated automatically on first load.

## Development & Testing

No `npm install` step is needed — tests run directly with Node's native TypeScript stripping and test runner:

```bash
npm test
```

## License

MIT
