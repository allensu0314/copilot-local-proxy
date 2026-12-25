# Local Copilot proxy

A Node HTTP service (no required npm dependencies) forwarding OpenAI Responses requests to
`https://api.githubcopilot.com`. By default native Responses models forward untouched to
`/responses`; `gemini-4-neon` (Gemini 4 Neon) is bridged to Copilot's
`/chat/completions` endpoint so Codex can use it over `wire_api = "responses"`.
The proxy itself needs no VS Code, nested coding agent, or external database.
Codex executes its own tools. Copilot licensing, model access, organization policies,
and usage limits still apply. The Copilot endpoint is not a guaranteed public
third-party API and may change.

## Set up with a coding agent

**Proxy only (Windows, Linux, macOS):** paste this into an agent running on
the computer where you use Codex. The real verification request can consume usage.

```text
Set up the local Copilot proxy for me using https://github.com/allensu0314/copilot-local-proxy. Follow AGENTS.md, use the dedicated Codex CLI profile, and verify it with a real request.
```

For Codex desktop, replace “use the dedicated Codex CLI profile” with “make it
the default for new local Codex desktop chats.” [Agent setup guide](AGENTS.md)

## Agent quick start: optional image MCP (Windows)

For **the proxy plus image generation**, give your local agent this instead:

```text
Use the Windows image quick start in https://github.com/allensu0314/copilot-local-proxy.
Work as my Codex user. Check the platform and versions; let me complete any login.
From a trusted permanent clone run: node manage.mjs image check --with-proxy
Only if preflight passes, run: node manage.mjs image install --with-proxy
Leave a healthy proxy, desktop defaults, other MCPs and approvals alone.
Run node manage.mjs image check and report the registration and discovered tool.
Do not send inference or image requests.
```

The proxy routes **Codex inference**. The optional `copilot_image` stdio MCP
uses the **official GitHub Copilot CLI** separately for text-to-image calls
(`gpt-6.3-astra` and its `image_generation` tool). No image API key, external
archive, `npm install` or `pip install` is needed. Cloning does not run setup.

### Before installing

- Use Windows 10/11 on the same machine and OS account as Codex. Put Node.js
  22+, Python 3.12+ (`python.exe`), PowerShell 7 (`pwsh.exe`), GitHub CLI
  (`gh.exe`) and the [official Copilot CLI](https://docs.github.com/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli)
  on PATH. Copilot can be an `.exe` or the npm PowerShell launcher. It must
  support tool filtering, `preToolUse` hooks, JSONL and `--usage-output-file`.
  Windows PowerShell and System.Drawing decode the PNGs and build compact JPEG inline previews.
- Use Codex 0.134+ with v2 profiles and `mcp add` / `mcp list --json`
  (tested with 0.179.0). Setup finds the desktop app's bundled CLI or
  `codex.exe` on PATH. MCP-only setup also accepts a Codex npm `.ps1` launcher.
- Sign in with **your own** GitHub account: `gh auth login --hostname github.com`.
  Use `copilot login` if the official CLI also prompts you to sign in. Its
  isolated image sessions rely on the saved `gh` login, not a temporary
  environment token. Your plan and organization must allow the Copilot CLI,
  Astra and image generation; the proxy also needs `gpt-6.1-sol`. Setup checks
  `gh` login and CLI capabilities, not image entitlement or available credits.
  It does not elevate, install global dependencies or sign in for you.

### From a trusted clone

For a first proxy install, use a **permanent** full Git clone on a local fixed
drive, not a temp directory or linked worktree. Use ASCII paths without `%`
or `!` for the clone and `pwsh.exe` because of the Windows `.cmd` launcher.
Spaces are fine. In PowerShell, from the desired parent directory:

```powershell
git clone https://github.com/allensu0314/copilot-local-proxy.git
cd copilot-local-proxy
```

Run these from the repository root. The second command includes preflight
and is the **one-command setup**:

```powershell
node manage.mjs image check --with-proxy
node manage.mjs image install --with-proxy
```

- **Healthy managed proxy:** setup checks the recorded source, task, CLI
  profile and `/health` on the saved port, then installs only the MCP. It does
  not switch checkouts, reinstall or restart the proxy.
- **No proxy:** if there is no conflicting state and port `39117` is free,
  setup runs `node manage.mjs install` once, verifies it, then installs the
  MCP. This requires Task Scheduler and Windows Script Host, creates the
  sign-in task and `copilot-local` **CLI profile**, and checks the online
  model catalog. Use `node manage.mjs codex` to start that profile. This does
  **not** make the proxy the desktop default. Only choose the separate
  [desktop setup](#windows-linux-and-macos) if you want to change providers.
- **MCP only:** use the commands below to keep your current inference
  provider or use a nonstandard proxy. Combined setup requires the standard
  Windows proxy state and `%USERPROFILE%\.codex`. MCP-only setup honors an
  absolute `CODEX_HOME`, including spaces and non-ASCII characters.

```powershell
node manage.mjs image check
node manage.mjs image install
```

### Verify and use

After either install, run `node manage.mjs image check`. Look for
`Registration: installed` and `copilot_image / generate_copilot_image`.
This checks the effective Codex registration and actually starts the MCP
and lists its tools; it does not generate an image. Open a **new local Codex
session** using the same user configuration. Check `/mcp` in interactive
Codex for `generate_copilot_image`. Reopen the app if an existing session
cached the old tool list. Bots using a separate home or not inheriting host
MCPs do not gain this tool.

Example request that **may consume credits**, only when you want images:

```text
Use generate_copilot_image for three coastal keyframes in this turn: two with
the same sunrise description, then a close-up of breaking waves. Report each
path, dimensions and usage. Do not retry failures.
```

Each call takes just `prompt` and saves one validated lossless PNG untouched at
`copilot-image\runs\<UUID>\image.png` under the Codex home (`path` in the JSON
text block). When the original PNG exceeds 160 KiB, the MCP returns a compact
JPEG inline preview (`image/jpeg`, `<= 160 KiB`, max edge `768 px`, also saved
as `preview.jpg`) using built-in Windows `System.Drawing` so large frames do
not bloat Codex or proxy payloads; smaller PNGs are returned inline as
`image/png`. If preview encoding fails or cannot meet the byte budget, the call
still succeeds (`isError: false`) with the lossless `path` and omits the inline
image (`inlinePreviewOmitted: true`). To override inline behavior without
changing the saved PNG, set environment variables (or equivalent server flags):
`COPILOT_IMAGE_FULL_INLINE=1` or `COPILOT_IMAGE_INLINE_MODE=full`
(`--full-inline` / `--inline-mode full`) to return the full lossless PNG inline,
`COPILOT_IMAGE_INLINE_MODE=none` (`--inline-mode none`) to return metadata and
`path` only, or tune `COPILOT_IMAGE_PREVIEW_MAX_BYTES` (`--preview-max-bytes`,
default `163840`) and `COPILOT_IMAGE_PREVIEW_MAX_EDGE` (`--preview-max-edge`,
default `768`).

Calls can repeat, including identical prompts, in one turn. There is no added
frame/credit cap or per-frame confirmation in the MCP. **Host approval and
billing policies still apply**; noninteractive sessions may deny tools. Each
isolated CLI run permits one text-to-image operation, times out after 210
seconds and is not retried. Even a failed call can consume credits.
`cliCredits` is the CLI total; do not add `imageCredits` again. `partial` is a
subtotal and `unavailable` does not mean free. Outer Codex inference is
separate. An `unconfirmedPath` on error is not a successful result.

### Troubleshooting and removal

- Missing CLI, denied script or invalid login: install/update the indicated
  official tool, check your PowerShell policy and saved `gh` login, then run
  preflight again. For a 403 or 429 check organization access or usage limits.
- Conflicting server, modified script, task, port or incomplete state: stop
  and inspect rather than overwriting it. See [proxy diagnostics](#status-and-troubleshooting).
  The two installs are not one transaction. A failed proxy installer can leave
  partial state; if the proxy succeeded but the MCP failed, fix the error and
  rerun only `node manage.mjs image install`. This also updates the managed user
  script (`copilot-image\copilot_image.py`) after pulling repository updates or
  moving a CLI (unless the installed script was modified locally). Open a new
  local Codex session after updating. Repeating setup does not add duplicate
  registrations.
- `node manage.mjs image remove` removes only the managed user registration
  and script, preserving other settings, images, usage files and logins.
  `node manage.mjs uninstall` from the owning proxy checkout removes the
  proxy separately. Neither command removes the other component.

## Windows, Linux, and macOS

The HTTP service runs on all three platforms with Node 22+ and a stored GitHub
CLI (`gh`) login entitled to Copilot. PowerShell 7 is required only on Windows.
No npm dependencies need to be installed.

| Platform | Background startup | Local state and key |
| --- | --- | --- |
| Windows | Existing per-user Task Scheduler task | `%LOCALAPPDATA%\CopilotProxy`, DPAPI-encrypted key |
| Linux | `systemd --user` service | `$XDG_STATE_HOME/copilot-proxy`, or `~/.local/state/copilot-proxy`; directory `0700`, key `0600` |
| macOS | User `launchd` agent | `~/Library/Application Support/CopilotProxy`; directory `0700`, key `0600` |

Run from this checkout after installing Node, GitHub CLI, and Codex:

```sh
gh auth login --hostname github.com
npm test
node manage.mjs install
node manage.mjs codex
```

Use `node manage.mjs install --desktop` to select this provider for new Codex
desktop chats. Without `--desktop`, the dedicated `copilot-local` CLI profile
is installed and desktop defaults are preserved. Requires a Codex client with
v2 configuration profiles and command-backed authentication (0.134+).
On Windows, the command delegates to the existing PowerShell installer and
launcher. The Windows commands below remain supported.

Linux/macOS installation records the absolute Node and GitHub CLI paths, so
login services can run without an interactive shell's PATH. The generated
Codex auth command reads the local key with Node; it does not require
PowerShell. The source checkout and the recorded executable paths must remain
available; reinstall after moving them. A reinstall preserves the local key,
backs up changed Codex configuration, and retains an enabled desktop integration.

For a Linux container, WSL session without systemd, or foreground development:

```sh
node manage.mjs install --no-service --port 39117
npm start
# In another terminal:
node manage.mjs codex exec "Reply exactly CONNECTED. Do not use tools."
```

`--no-service` is available on Linux/macOS. Run `npm start` under the process
manager of your choice. Linux/macOS services start at user login; Linux does
not enable system-wide lingering or require sudo. A Linux user session must
provide a working `systemctl --user` bus. macOS installation requires a logged-in
GUI session. Use `--no-service` when these facilities are unavailable.

The service can locate its installation configuration and local key without
environment bearer credentials. `COPILOT_PROXY_CONFIG` selects an explicit
configuration file; `COPILOT_PROXY_LOCAL_TOKEN_FILE` selects a local key file.
On Unix, the key must be a regular file owned by the current user, with no group
or other permissions; symlink keys are rejected. `COPILOT_PROXY_DATA_DIR`
selects a custom Linux/macOS state directory at installation time.
`COPILOT_PROXY_CODEX_PATH` optionally selects the Unix Codex CLI executable.

Linux/macOS write redacted rotating `service.log` / `service.previous.log` files
in the state directory, with a 2 MiB rotation threshold. Useful native controls:

```sh
# Linux
systemctl --user status copilot-proxy.service
systemctl --user restart copilot-proxy.service
systemctl --user disable --now copilot-proxy.service
# macOS (run in a logged-in GUI session)
launchctl print "gui/$(id -u)/com.copilot.proxy"
launchctl kickstart -k "gui/$(id -u)/com.copilot.proxy"
launchctl bootout "gui/$(id -u)/com.copilot.proxy"
```

Remove the managed service, local key, and client integration with
`node manage.mjs uninstall`. Logs and configuration backups are retained;
desktop values changed by the user after installation are preserved. A manually
started foreground process must be stopped separately before uninstalling.
Unmanaged client profiles, providers, and service files are never overwritten.

GitHub Actions runs the test suite on Windows, Linux, and macOS with Node 22
and 24, including native service-file validation on Unix.

## Windows installed usage

If you enabled `--desktop`, open the installed **Codex desktop app**, select
**Codex** mode, and start a **new local chat**. On this app build the window
is titled ChatGPT. The desktop
default provider is **Local GitHub Copilot**; no terminal command, VS Code
window, or environment variable is needed. Existing chats may retain their
previous provider. If a new chat retains the old provider, fully quit and reopen
the app before creating another chat.

The desktop integration backs up `~\.codex\config.toml` under the protected
`%LOCALAPPDATA%\CopilotProxy` directory. It changes only the top-level default
provider and disables unsupported hosted web search, then adds a marked
`model_providers.copilot-local` block. Existing model, reasoning level, tools,
MCP servers, permissions, and other providers are preserved.

The CLI remains available as an **optional** alternative in a new terminal:

```powershell
codex-copilot
codex-copilot exec "Reply exactly CONNECTED. Do not use tools."
```

In an already-open terminal, use:

```powershell
& "$env:LOCALAPPDATA\CopilotProxy\bin\codex-copilot.cmd"
```

The launcher finds the installed Codex app's bundled CLI, including after app
updates, and selects `~\.codex\copilot-local.config.toml`. It does not replace
Codex or modify existing client authentication.
If `codex` is already on PATH, `codex --profile copilot-local` is equivalent.
The profile defaults to `gpt-6.1-sol`, medium reasoning, HTTP/SSE Responses,
and disables hosted web search. Other account-enabled native Responses models
can be selected with `-m`; adjust the profile's context window for that model.
Existing client tools/MCP configuration is inherited normally.

## Using Gemini 4 Neon (`gemini-4-neon`)

GitHub Copilot serves **Gemini 4 Neon** (`gemini-4-neon`) only on
`/chat/completions`, whereas Codex requires `wire_api = "responses"`. When a
request to `POST /v1/responses` specifies `model: "gemini-4-neon"`, the proxy
translates the Responses request and SSE/JSON response to and from Copilot's
`/chat/completions` endpoint, preserving tool calls (including namespaced and
custom tools), image inputs, token usage, and `reasoning_text` /
`reasoning_opaque` round-tripping.

- **Codex CLI (all platforms):**
  ```sh
  node manage.mjs codex -m gemini-4-neon
  # Optional: raise context window (max prompt tokens 983,040) or reasoning effort (low|medium|high|xhigh)
  node manage.mjs codex -m gemini-4-neon -c model_context_window=983040 -c model_reasoning_effort=high
  ```
- **Codex CLI (Windows launcher):**
  ```powershell
  codex-copilot -m gemini-4-neon
  codex-copilot exec -m gemini-4-neon "Reply exactly CONNECTED. Do not use tools."
  ```
- **Codex desktop app:** After installing or updating the proxy with `--desktop`
  (`install.ps1 -Desktop` or `node manage.mjs install --desktop`), fully quit
  and reopen the Codex desktop app. The proxy advertises `gemini-4-neon` to
  Codex's model catalog (`GET /v1/models?client_version=...`) whenever your
  Copilot account has access to it, so **Gemini 4 Neon** appears directly in the
  **Select model** dropdown alongside the built-in models (with `low`, `medium`,
  `high`, and `xhigh` reasoning levels). You can also set
  `model = "gemini-4-neon"` at the top of `~/.codex/config.toml` to make it your
  default.

Notes for `gemini-4-neon`:
- Supported reasoning efforts are `low`, `medium`, `high`, and `xhigh`. Codex
  values `max`/`ultra` are clamped to `xhigh`, `minimal` maps to `low`, and
  `none` omits `reasoning_effort`.
- Stateful Responses options (`previous_response_id`, `conversation`,
  `background: true`), hosted Responses tools (such as `web_search`), and
  `POST /v1/responses/compact` are rejected with HTTP 400 rather than silently
  ignored.

Base URL: `http://127.0.0.1:39117/v1`. Supported routes:
`GET /health`, authenticated `GET /v1/models`, `POST /v1/responses`, and
`POST /v1/responses/compact` (native Responses models only; requires upstream
support). No WebSocket bridge or server-side tools.

## Optional native Responses upload controls

Both switches are **off by default**. Set either or both in the proxy worker's
environment, not in a prompt, request header or Codex profile. Only `1` enables
a switch. Apply changes on the next worker start; unset or set to `0` to revert.
An existing scheduled task or user service does not inherit a new terminal's
environment. For example, for a separately configured foreground worker:

```powershell
$env:COPILOT_PROXY_UPSTREAM_GZIP = '1'
# The next two lines are only for optional lossy previews:
npm install --no-save --package-lock=false --ignore-scripts sharp@0.35.6
$env:COPILOT_PROXY_HISTORY_PREVIEWS = '1'
npm start
```

For an installed Windows task, the optional, user-managed file
`%LOCALAPPDATA%\CopilotProxy\upload.json` survives reinstalls. Use exactly
these two keys with string values `"0"` or `"1"`; for gzip only:

```json
{"COPILOT_PROXY_UPSTREAM_GZIP":"1","COPILOT_PROXY_HISTORY_PREVIEWS":"0"}
```

The supervisor overrides only these two variables in the Node worker. Without
the file, the inherited environment applies. From the installed checkout,
when idle, run `node manage.mjs install --restart-only` (add `--port` for a
nondefault port). This Windows-only mode checks settings, task ownership,
worker and listener before restarting the existing task. It refuses open
connections, does not reinstall, and never rewrites Codex or the task.
Invalid settings stop the restart before the current task is touched. To
disable both options even if inherited, set both values to `"0"` and repeat
the idle restart. Confirm `/health` and the `listening` entry in `service.log`
for the new PID and switches. For eligible requests with gzip enabled, the
`request` entry reports `upstream_encoding`, `uncompressed_bytes` and
`upstream_bytes` for the last attempt to receive upstream headers.

Only stateless native `POST /v1/responses` requests with `store: false` and
no previous response, conversation, background execution or non-identity
content encoding qualify. The proxy still expects uncompressed client JSON.
Compaction, model discovery, the Gemini bridge and its existing image policy
are unaffected. Neither option enables remote storage, WebSockets, conversation
tracking or a cross-request preview cache.

- `COPILOT_PROXY_UPSTREAM_GZIP=1` uses asynchronous gzip (level 3) **after**
  any previews. Requests below 16 KiB or saving less than 10% stay plain.
  The transport sends the actual encoded length. Gzip preserves the JSON bytes
  and adds no inference retry. On HTTP 415 (`copilot_gzip_rejected`), disable
  it before retrying manually. Other upstream errors keep normal handling.
  Compatibility can vary by endpoint/model. HTTP 413 may concern decoded
  bytes; gzip cannot fix token limits, the local upload cap or every 413.
- `COPILOT_PROXY_HISTORY_PREVIEWS=1` needs the optional `sharp` package above
  in each release directory. If unavailable, images pass through with a
  `history_previews_unavailable` log event. Only structured `input_image`
  parts of matched function/custom tool outputs within a user turn qualify.
  The newest tool-image turn stays intact, even during later text follow-ups.
  Direct user images, URLs, files, explicit high/original detail, unsupported
  formats and unpaired outputs are not rewritten. No image is removed.
- Older inline single-frame PNG/JPEG images (192 KiB to 8 MiB, up to 16 MP,
  longer side over 768 px) become aspect-preserving 768 px previews only if
  at least 20% smaller. Alpha stays PNG; opaque images use JPEG quality 82
  with 4:4:4 chroma. Processing is serial in memory, oldest first, with a
  48 MiB / 96 MP per-request conversion budget. Excess or failed inputs stay
  original. `history_previews` logs counts and URL bytes saved, never images.
  Repeated conversion costs CPU. Downsampling can obscure small text or color
  details; disable previews or supply the original again for detailed review.
  Aging a turn into a preview can break a cached prompt prefix once; unchanged
  older inputs use the same settings, not a sliding request-size target.
  Codec/version changes can also affect the prefix. Cache hits are not guaranteed.

## Install / reinstall

This Windows installer requires Node 22+, PowerShell 7, Windows Script Host,
the installed Codex client (0.134+ profile format and command-backed provider
authentication), and a stored `gh` login whose account is entitled to Copilot:

```powershell
npm test
pwsh.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\install.ps1 -Desktop
```

No npm install is needed. The installer uses a dedicated per-user Task
Scheduler task, **CopilotProxy**, with an interactive sign-in trigger and no
elevation. After reboot, it starts **after this user signs in**, not before.
It starts immediately on installation, runs on battery, and has no execution
time limit. A small hidden PowerShell supervisor restarts a failed Node worker
after 2-60 seconds. Windows Script Host starts the supervisor without a visible
console. Reinstall from this checkout to migrate an older task to the new
launcher. A native one-minute repeating trigger also restarts a
missing supervisor, including after a force-kill; overlapping starts are ignored.
The task's failure-restart policy is an additional safeguard.
The task explicitly uses normal scheduling priority (4). Windows' default
task priority (7) can severely delay child process startup on a busy devbox,
causing even `gh --version` to exceed the credential helper's deadline.
Installation checks authenticated model access through the actual background
worker, not just listener health.
The source directory must remain in place. Reinstall after moving it.
Reinstalling backs up an existing managed profile; an unrelated profile/task
is never overwritten. A previously enabled desktop integration stays enabled
on reinstall. Omit `-Desktop` on a new installation for CLI-profile-only setup.

## Credentials and safety

Upstream credentials stay in GitHub CLI's existing OS credential storage.
`gh auth token --hostname github.com` is captured internally, never logged.
Inherited `GH_TOKEN`, `GITHUB_TOKEN`, and `COPILOT_GITHUB_TOKEN` are deliberately
ignored so an app-injected temporary token is not persisted or required at
sign-in. The stored token is reread every five minutes and after a 401; only a
changed token is retried, before any response stream starts. Long-lived OAuth
revocation/expiration still requires renewing the legitimate `gh` login; this
service cannot renew an authorization that GitHub has revoked.

A separate random local bearer key on Windows is DPAPI-encrypted for this user at
`%LOCALAPPDATA%\CopilotProxy\local-key.dpapi`. That directory is ACL-restricted
to this user and SYSTEM. Codex retrieves only this local key through
`token.ps1`; no secret is written into its TOML, source, command-line arguments,
or logs. Do not print the token helper's output or enable HTTP body/header
debug logging. Same-user processes are within the trust boundary.

Only IPv4 loopback is bound. Browser-origin and non-loopback Host requests
are rejected, with no CORS permission. Only the fixed Copilot upstream is used,
redirects are forbidden, and client headers are not forwarded. Requests are
limited to 128 MiB before optimization, eight active operations, a 30-second
upload, and ten minutes overall. Streaming uses backpressure and cancels
upstream on client disconnect.
Upstream requests use Node's HTTP/1.1 `node:https` transport (per-request
connections rather than Node 26's multiplexed HTTP/2 `fetch`, with active TCP
keepalive, 15-second idle pool eviction, a 10-second connect timeout, and no
5-minute undici headers/body timeout), so one stalled stream cannot cascade-fail
concurrent requests and long reasoning pauses remain governed by the ten-minute
overall deadline. Dispatched SSE `keepalive`
events (`event: keepalive`) keep idle streams alive every 15 seconds between
events so Codex's `stream_idle_timeout_ms` resets even when the model thinks
silently (unlike SSE comments, which Codex's parser discards). Each
event is buffered only until its delimiter (up to 16 MiB). For eligible early
stream recovery, up to 1 MiB of initial lifecycle/reasoning-item events is also
held until the first non-prefix event; the whole response is never buffered.
Native terminal events end the local stream immediately,
without waiting for upstream HTTP EOF. If HTTP EOF follows a complete JSON
event without its final blank line, only that missing delimiter is repaired.
The proxy never invents `response.completed`. A real truncation or stream
transport failure produces a native `response.failed` event containing the
request ID. The installed Codex client ignores generic SSE `error` events for
these failures, even with a nested error object, and otherwise falls back to
the misleading `stream closed before response.completed` message. Copilot
error envelopes are converted to redacted `response.failed` events as well.
Copilot can still truncate a generation upstream. A stateless `POST /v1/responses`
with `store: false`, no conversation/previous-response reference, no background
execution, and only client-side function/custom tools (or no tools) can recover
from an early EOF or transient body reset up to twice. Initial
`response.created`, `response.in_progress`, reasoning-item added/done, and
reasoning-summary events (up to 1 MiB) are withheld and discarded on retry, so
only the successful attempt's response ID and reasoning prefix reach Codex.
Dispatched `keepalive` events continue during initial reasoning.
Any assistant text delta, tool-call event, unknown event, or prefix-buffer
overflow commits the attempt and permanently disables stream retries.
Stored/stateful/background requests, hosted tools, native terminal failures,
HTTP errors, and provider error envelopes do not trigger stream recovery.
Retries share the original ten-minute deadline, use backoff, and stop on client
cancellation. Failed accepted attempts can still consume Copilot usage even
when their prefix is discarded. Partial output is never replayed, and a
completed response is never synthesized.
Connection-establishment failures (temporary DNS failure, refused/unreachable
connections, or a connect timeout) are retried up to five times, with delays of
250 ms, 1 s, 4 s, 10 s, and 20 s within the same overall deadline. With Node's
default ten-second connect timeout, six timed-out attempts allow approximately
95 seconds for a temporary outage to clear. This recovery applies in existing
long-running chats as well as new ones, and stops on client cancellation.
Transient resets/timeouts reported by Node's
`undici:client:connectError` diagnostics are also retried: this event proves
connection establishment failed before dispatching HTTP headers. The original
error object is tracked in a weak set, without retaining diagnostic payloads,
URLs, or headers. Certificate and unknown errors are not retried.
Pre-header connection resets without that evidence, ambiguous timeouts,
and committed streams are not replayed: Copilot may have already
accepted those requests. Rate limits are never automatically retried.

An explicit **HTTP 408 from Copilot** before response headers reach Codex is
different from a local network timeout. For stateless `POST /v1/responses`
requests with only client-side tools or no tools, the proxy retires the timed-out
connection and retries once with the same payload and request ID. It waits at
least 250 ms and honors numeric `Retry-After` values. It skips the retry if the
delay is invalid or would exhaust the original deadline. Look for
`upstream_408_retry` in the log. A second 408 is returned to Codex. The local
30-second upload timeout is unchanged.

An upstream **HTTP 413** on inference or compaction is returned as HTTP 400 with
`context_length_exceeded`, the error contract Codex recognizes as a full context.
This lets Codex account for the overflow and use its compaction flow rather than
treating it as an unexpected transport status. Retry the turn or use `/compact`;
if the request is still too large, reduce large attachments or tool output.
The proxy does not replay the oversized request or silently delete history.
`upstream_request_too_large` records the request ID, upstream status, and byte
count only. The local 128 MiB upload cap still returns `request_too_large` with
HTTP 413; model-list errors are not reclassified.

When switching models or forking a chat, a native model may reject another
provider's encrypted reasoning. Only after an explicit HTTP 400 encrypted-content
verification failure, the proxy retries a stateless `POST /v1/responses` once
without encrypted reasoning items. Messages, tool calls, tool outputs and
compaction items are preserved. The `encrypted_reasoning_retry` log entry
records only the request ID and number of removed items.
Tool continuations are identified as agent requests, not new user prompts.
Upstream error bodies are not echoed or logged.

## Status and troubleshooting

```powershell
Invoke-RestMethod http://127.0.0.1:39117/health
Get-ScheduledTask -TaskName CopilotProxy
Get-Content "$env:LOCALAPPDATA\CopilotProxy\service.log" -Tail 15
```

Health checks confirm the listener only, not licensing or upstream reachability.
The two rotating service logs contain request IDs, status, timing, and redacted
credential-helper outcomes, never prompts, tool output, or credentials.
Transport failures also record an allowlisted error code, attempt number, and
whether a safe connection retry will occur, including `retry_delay_ms` when
retrying. `upstream_connection_recovered` records the successful retry's attempt
number. Exhausted connect timeouts return `upstream_connect_timeout`, with the
allowlisted transport reason and attempt count in the error message.
`phase: "connect"` identifies a failure observed during connection establishment;
`phase: "unknown"` must not be
interpreted as proof the POST was never sent. Match the response's `x-request-id`
header to the log's `request_id`. A 502 indicates a failed upstream connection,
not proof that the stored GitHub login is invalid; unknown transport errors are
recorded as `unknown` without logging their potentially sensitive messages.
For example, repeated `UND_ERR_CONNECT_TIMEOUT` entries with `phase: "connect"`
mean a connection could not be established before HTTP dispatch. They do not
indicate an expired chat session or a rejected credential. A network outage that
outlasts the bounded recovery window can still fail; check VPN/network
reachability and retry the turn once connectivity returns.
For SSE, request logs also contain the last allowlisted event type and any
native terminal event. `completed` refers to local HTTP delivery, not model
completion; only `terminal_event: "response.completed"` confirms that native
completion was observed. `repaired_final_delimiter` identifies an EOF framing
repair. `upstream_stream_error` records a missing terminal event, transport
failure, deadline, or client disconnect without logging event bodies.
`upstream_stream_retry` records an eligible early-stream recovery with
`stream_attempt` and `output_committed: false`. `last_item_type` distinguishes
reasoning, text-message, and tool-call items without recording their contents.
The final request log reports the last attempt's terminal event and attempt
number; `output_committed` means the non-replaceable stream prefix has been sent.
`upstream_stream_incomplete` means the upstream ended without a terminal event.
`upstream_reported_error` means Copilot sent an error envelope; its code is
allowlisted in `provider_error_code`, never its message or body.
`github_auth_timeout` means the credential helper timed out, **not** that the
login is invalid: check task priority/process health before signing in again.
`github_auth_not_signed_in` means no stored login was found; use
`gh auth login --hostname github.com` in that case. A provider 401 means
the stored credential was rejected. A 403 means check entitlement or policy.
The proxy allows eight active requests and queues up to eight more in arrival
order for up to 15 seconds without sending them to Copilot. If the queue is
full or the wait expires, the proxy returns HTTP 429 (`proxy_busy`) with
`Retry-After: 2`. The request log records `queue_wait_ms` for queued requests
and distinguishes local `proxy_busy` from upstream `copilot_http_429` in
`error_code`. Upstream 429s are still returned without retrying.
Model/endpoint availability is never silently substituted.

```powershell
Stop-ScheduledTask -TaskName CopilotProxy
Start-ScheduledTask -TaskName CopilotProxy
```

The watchdog undoes a stop within a minute. To leave it stopped, first run
`Disable-ScheduledTask -TaskName CopilotProxy`, then stop it. Run
`Enable-ScheduledTask -TaskName CopilotProxy` and start it to resume.

## Uninstall

```powershell
pwsh.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\uninstall.ps1
```

Removes the task, worker, managed profile, local key, and launcher/PATH entry.
Restores the previous desktop provider/web-search setting only when the
installed values are still selected, and removes the marked provider block.
Leaves source, redacted logs, and configuration backups. It never signs out of
GitHub or overwrites unrelated config edits. To revert only the desktop
selection while keeping the service, run `.\configure-desktop.ps1 -Remove`.
