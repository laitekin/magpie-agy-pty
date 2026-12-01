# magpie-agy-pty

A magpie provider plugin that serves Gemini and Antigravity models to any agent
magpie serves (Codex, Claude Code, OpenCode, …) by driving the official
`agy` CLI in its **interactive mode**, through a real pseudo terminal. It is
magpie's Claude Code bridge (`internal/gateway/claude_subscription.go`,
`internal/claudetui`) done for agy:

- agy signs in and makes every model request itself. The plugin types each
  turn into it, as a person would.
- One agy process holds one conversation. A follow-up turn is typed into the
  same process; the history is never told again.
- The caller's tools reach agy as an MCP server. A tool call agy makes waits
  in agy while the caller runs it; the caller's next request brings the
  result, which answers the call in the same process.
- Replies stream as agy receives them.

## Install

Without GitHub or npm (a package with its dependency, served from
magpie.latekin.cloud): downloads to `~/magpie-agy-pty` (or the folder
given), adds it to magpie, or reloads it when it is there already. Run it
again to update.

```bash
curl -fsSL https://magpie.latekin.cloud/dl/install.sh | sh
```

From GitHub:

```bash
magpie plugin add github:laitekin/magpie-agy-pty
magpie plugin login agy-pty
```

magpie has bun install it from GitHub with its dependency
(`@xterm/headless`, the terminal the plugin reads agy's screen with).
`magpie plugin update` brings it up to the repository's latest.

From a checkout instead (to change the code): clone it, `bun install` in
it, and add the folder; magpie loads a plugin added by path as it is, and
a change is loaded once the plugin is turned off and on again.

```bash
git clone https://github.com/laitekin/magpie-agy-pty.git ~/magpie-agy-pty
cd ~/magpie-agy-pty && bun install
magpie plugin add ~/magpie-agy-pty
```

Each machine also needs the official `agy` (default `~/.local/bin/agy`,
else set `AGY_PTY_BIN`) and `curl` (agy's hooks call back with it).

In magpie's Docker image, put both under the mounted `/config`
(`/config/plugins-local/magpie-agy-pty`, `/config/home/.local/bin/agy`),
owned by the container's user, and add it from inside the container:

```bash
docker exec <container> /magpie plugin add /config/plugins-local/magpie-agy-pty
```

Sign-in methods:

| Method | What it keeps |
| --- | --- |
| Gemini API key (agy) | the key, a base URL (`GOOGLE_GEMINI_BASE_URL`, empty for Google's) and an optional HTTP proxy |
| agy env file | the same, read from a `KEY=value` file such as `~/.gemini/antigravity-cli/sub2api.env` |
| Google account (agy sign-in) | the id of the account's own HOME, where agy keeps the sign-in, and an optional HTTP proxy |

The Google sign-in is agy's own (`agy acp --login`, as the agy-tui-bridge
plugin found it): magpie opens Google's link, and the code the page shows is
pasted back. The account gets its own HOME (`<data>/accounts/<id>`), and agy
keeps its token there in `.gemini/antigravity-cli/antigravity-oauth-token`.
agy writes that file instead of the system keyring when it runs over SSH, so
every Google account's agy gets `SSH_CONNECTION`, and accounts never share
a keyring entry. The plugin never reads the token's fields:

- Each conversation's HOME gets a copy of the file when its agy starts.
- When that agy ends, a token it renewed goes back to the account. It goes
  back only if the account's own token is still the one given (another
  conversation may have renewed it first, or the user signed in again), and
  it is written to a temp file and renamed into place.
- Saved as a key, not as an OAuth token, so magpie never tries to renew it;
  agy renews its own.

A Google account that agy refuses ("Eligibility check failed … not currently
available in your location") is answered 403 with that reason, not a
timeout. Its region is the proxy's, so the account's proxy is asked at
sign-in.

The models are `agy-pty/<id>`, the ids `agy models` lists for the account
(`gemini-3.8-flash-high`, …).

## How a request is served

```
caller ──► magpie gateway ──(Anthropic Messages)──► plugin fetch (bridge.mjs)
                                                        │ types the turn (pty.mjs)
                                                        ▼
                                                   agy, interactive, in a pty
                                    model requests │            ▲ tool calls (MCP)
                                                   ▼            │
                              tap (server.mjs) ──► Gemini API   mcp.mjs ◄── results in the caller's next request
                                   │ copy of the streamed reply
                                   ▼
                              Anthropic SSE back to magpie (anthropic.mjs)
```

- **Per-conversation HOME** (`home.mjs`): `<data>/convs/<id>/home`. agy's MCP
  config is one per HOME and each conversation has its own tools, so two
  conversations never share one. It holds the seeded settings and first-run
  state, `config/mcp_config.json` (the run's MCP URL), `config/hooks.json`
  (PreToolUse and Stop), and `config/agents/magpie.md`.
- **The agent** (`tools.mjs`): `excludeDefaultComponents: true` removes agy's
  built-in tools (shell, files, browser) and default prompt sections. Its
  prompt is the caller's system prompt, plus the caller's tools with their
  schemas. agy loads MCP tools lazily behind one `call_mcp_tool`, whose
  schemas a default agent would read from files with tools this agent
  doesn't have. The PreToolUse hook allows `call_mcp_tool` on `magpie` with a
  known tool and denies anything else. Settings pre-allow
  `mcp(magpie/<tool>)`, so agy never asks.
- **Streaming** (`server.mjs`, `gemini.mjs`): with an API key, agy's
  `GOOGLE_GEMINI_BASE_URL` is the plugin's loopback tap. The tap sends each
  request on to the real base URL as agy made it (key, body, headers) and
  reads a copy of the conversation's own `streamGenerateContent` reply. agy's
  side requests (titles, summaries) pass through unread.
- **Turn end and usage**: agy's `Stop` hook ends a turn. Usage comes from the
  tap's `usageMetadata`, else from `transcript_full.jsonl` (`transcript.mjs`).
- **Finding the run** (`anthropic.mjs` `chain`, `bridge.mjs`): a reply
  registers the key of the conversation as the caller now holds it. Text is
  squashed, thinking dropped, and tool calls are known by name and input, so
  a client that re-splits text or renames ids still matches. In order:
  1. The run waiting under the request's key gets the new words, or answers
     its parked tool calls.
  2. A run let go is resumed from its HOME with `agy --conversation <id>`
     (`<data>/index.json`), also after a host restart.
  3. Only a conversation the plugin never had is told its history, once.
- **Changes mid-conversation**: if the caller's instructions, tools or model
  change, the conversation goes on in a new process started with them
  (`--conversation`).

## Run management

| Setting (env of the magpie that hosts the plugin) | Default | |
| --- | --- | --- |
| `AGY_PTY_BIN` | `~/.local/bin/agy` | the agy binary |
| `AGY_PTY_DATA` | `~/.local/state/magpie-agy-pty` | homes, index, shared files |
| `AGY_PTY_MAX_RUNS` | 4 | agy processes per account; the idle one used longest ago goes first, then a parked one older than 2 minutes, else 429 |
| `AGY_PTY_IDLE_MS` | 10 min | an idle run is let go (resumable) |
| `AGY_PTY_TOOL_WAIT_MS` | 30 min | a parked tool call waits this long for its result |
| `AGY_PTY_STALL_MS` | 5 min | a turn showing nothing is interrupted |
| `AGY_PTY_UPSTREAM_FAIL_MS` | 20 s | a turn the API keeps refusing (429/5xx) with nothing said is given up with the API's status, so magpie can rest the account or fall back |
| `AGY_PTY_KEEP_HOMES_MS` | 7 days | unused conversation homes are removed |
| `AGY_PTY_SCREEN` | on | stream from agy's screen when the tap can't see the reply (Google accounts) |
| `AGY_PTY_NO_TAP` | off | `1` turns the tap's words off, to try the screen with an API key |
| `AGY_PTY_DEBUG` | off | `1` logs to magpie's log and `<home>/../bridge.log` |

- **Accounts**: each account's runs are apart (keyed by key, base URL and
  HOME). Conversations are apart by HOME.
- **Cancel**: a caller that goes away mid-reply gets agy interrupted (Esc).
  The run waits for the turn again, and a retry continues in it.
- **Process cleanup**: agy starts a language server that leaves its process
  group, so a run is stopped by its whole process tree.
  - When magpie stops its plugin host, the host's exit ends every run.
  - A host killed outright hangs agy up through the pty. A child left behind
    is ended when the next host starts: any agy whose `HOME` is under
    `<data>/convs` and that no run holds. A `host.pid` lock keeps a second
    live host on the same data folder from doing this to the first.
- **agy's auto-updater** is off for every agy the plugin starts
  (`AGY_CLI_DISABLE_AUTO_UPDATE=1`). It starts detached and would replace the
  user's agy behind the runs.

## Limits

- Images in a turn aren't passed on (text only); the turn says so.
- A tool result can't be a resource link; text and images are passed.
- After an interrupt, agy keeps the partial turn; the retried turn follows it.
- Thinking is streamed only when the request asks for thinking blocks. A
  high-effort model can think for a long time before its first word. The
  stream is opened after 8 s and kept alive by pings.
- A Google account's replies stream from agy's screen (`lib/screen.mjs`),
  since agy talks to Google's own backend and the tap can't see it. Prose,
  lists, **bold**, *italic* and `inline code` are told as agy draws them.
  A heading, code block or table stops the screen for that step, and the
  rest comes from the transcript once agy writes the step. What was told is
  never taken back, and the finished text is the model's as written.
  `AGY_PTY_SCREEN=0` turns this off (a step at a time, from the transcript).
- A Google account's first-run terms screen is passed by the run itself,
  with the box that shares Interactions data with Google unticked.

## Tests

```bash
bun test
```

These are the unit tests: keys, the history split, the Gemini SSE parser,
tool names, the agent file, the Anthropic writer, and the Google sign-in
against a stand-in `agy acp --login`: link, code, token file, a refused
code, token write-back and its conflicts, the eligibility refusal. The Google sign-in hasn't been run against the real agy or Google yet.
