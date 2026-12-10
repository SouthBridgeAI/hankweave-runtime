# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- 

### Changed
- 

### Fixed
- 

## [0.15.0] - 2026-12-10

### Upgrading from 0.14

0.15 lets each codon choose the agent it runs on. Existing hanks need no change:

- **A hank that names no harness runs on pi, as before.** Claude Code is opt-in, per codon, after `hankweave harness add claude-code`.
- **`HANKWEAVE_OMP` now changes only the default harness.** A codon that names `harness` keeps it.
- **`--proxy`, `--without-proxy`, `--anthropic-base-url` and a `telemetry` block in `hankweave.json` are refused**, as 0.14 announced: remove them.
- **Scripts that read Hankweave's output:** `Invalid model` now means only a misspelled model (`Can't run` is a model this harness can't run here), and the startup line `Runtime →` is now `Harness →`.

### Added
- **Harnesses you choose per codon (spec 73).** A codon, a loop or the hank root can set `"harness"`: `"pi"` (the default), `"omp"`, `"claude-code"`, or a custom ACP harness declared in `hankweave.json`. The operator overrides every codon with `--harness <id>`, `HANKWEAVE_RUNTIME_HARNESS`, or `hankweave.json` `harness`, in that precedence. `HANKWEAVE_OMP` now changes only the default: a codon that names a harness keeps it. The plan records the harness every codon runs on, the default included, and an execution keeps its harnesses: resuming it with settings that would move a planned codon to another harness (another `--harness`, `HANKWEAVE_OMP` set or unset, an edited `harness` field) is refused at startup, before anything runs, naming the codons; resume with the settings it ran with, or start a new execution with `--new`. Model checks are per harness: each codon model is confirmed by its own harness's check, so `anthropic/claude-haiku-4-5` can run on pi in one codon and on Claude Code in the next. `pi/…` spellings run only on pi or omp, and `continue-previous` across harnesses is refused at validation
- **Claude Code over the Agent Client Protocol.** `harness: "claude-code"` runs a codon on Claude Code through `@agentclientprotocol/claude-agent-acp`, which the user installs; hankweave ships and depends on nothing of Claude Code. `hankweave harness add claude-code [--version <v>]` installs the last-tested adapter under `<HANKWEAVE_CACHE_DIR or ~/.hankweave>/harnesses/claude-code/<version>/`, and `hankweave harness list` shows installed versions beside the last-tested ones in the shipped `harnesses/tested.json`. The adapter is found through `HANKWEAVE_CLAUDE_ACP`, then an install, then `claude-agent-acp` on `PATH`; hankweave never installs one itself, and a missing one fails `--validate` and startup with the `hankweave harness add` command to run. Authentication stays with Claude Code (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, Bedrock credentials); each execution gets its own Claude Code config directory, so user settings, hooks, MCP servers and an interactive `claude login` stay out. The startup model check spends nothing: it checks the adapter's identity and capabilities, the Claude Code version, that the session takes the model, and the adapter's own auth status. Vetting: `intermediates/73-embeddable-hankweave/acp-vetting.md`
- `requirements.harnesses` in `hank.json`: harnesses a hank needs, checked by `--validate` and at startup like `requirements.tools`, naming the `hankweave harness add` command for one that is missing
- Custom ACP harnesses: `hankweave.json` `harnesses.<id> = { command, providers, fullAccessMode? }` runs any ACP-speaking agent as an untested harness. Only the operator's `hankweave.json` can name a command; a hank or bundle never can
- `hankweave harness check <id> [--model <provider>/<model>]`: the startup check of a harness without a hank, spending nothing: the adapter starts, the session takes the model (`anthropic/claude-haiku-4-5` by default for Claude Code: a full id, since Claude Code takes an alias such as `haiku` even when its key or token is rejected, which would hide a wrong key), and the agent says it is signed in; it names the credential variables that are set, never their values, and exits 1 with every way to sign in when it isn't. `harness add` now ends with how to sign Claude Code in (and that `claude login` isn't used) and the `harness check` command
- `--validate` warns when a dollar or token budget covers a codon on a custom ACP harness: such a harness reports usage only when the codon finishes, so the codon isn't stopped mid-way when it goes over; loops, extensions and later codons still check the cost it reported
- Adapters install and run without Node: `hankweave harness add` uses npm, else `bun` on `PATH`, else the standalone Hankweave binary's own Bun, and an adapter whose script starts with `#!/usr/bin/env node` runs on Bun when Node isn't on `PATH`. On Windows the adapters' `.cmd` bins start, and stopping an agent stops its whole process tree

### Changed
- A model the harness can't run here is reported as `Can't run '<model>': …` (no credentials, the harness unreachable or unavailable) instead of `Invalid model '<model>': …`, which now means only that the spelling is wrong. A Claude Code session that keeps `default` although the adapter offers the model and says it is signed in is reported as rejected credentials, with every way to sign in, instead of an unknown model with other models suggested
- **The startup lines name the harnesses a run uses.** `Runtime → pi 1.7.0` (the embedded pi, whatever the codons ran on) is now `Harness →` followed by each harness the hank's codons run on, in plan order, with what will run: `pi 1.7.0`, `omp <binary>`, `claude-code (adapter 0.114.0)`, or `claude-code (not installed)`

### Removed
- **`--proxy`, `--without-proxy` and `--anthropic-base-url` are refused.** 0.14 accepted them with a warning and ignored them; now each stops the run with a message naming it. Hankweave has had no LLM proxy since 0.14
- **A `telemetry` block in `hankweave.json` is refused.** 0.14 ignored it with a warning; now loading the file fails with a message naming the block. Hankweave has collected no telemetry since 0.14

### Fixed
- `--validate` printed every refused codon with a doubled bullet (`• - Codon …`); it is now `• Codon …`
- A run refused at startup by the hank's own checks (a model its harness can't run here, a missing requirement, a rule the hank breaks) no longer prints a stack trace after its message, as `--validate` never did. An unexpected error (a bug) still prints one

## [0.14.2] - 2026-12-07

### Changed
- **The models.dev licence text is `scripts/licenses/models.dev-LICENSE.md`** — Renamed from `models.dev-LICENSE` to match `bun-LICENSE.md`. `THIRD_PARTY_LICENSES` is unchanged.

## [0.14.1] - 2026-12-04

### Added
- **`hankweave --help` links to the docs** — The help text now ends with https://hankweave.southbridge.ai.

### Changed
- **npm's Homepage link opens the docs** — The published package's `homepage` is now https://hankweave.southbridge.ai instead of the GitHub repository, so the npm page's sidebar and `npm docs hankweave` lead to the docs; the Repository link still goes to GitHub.
- **Provider health checks cover only the providers your sentinels use** — A run used to check every provider it had a key for (listing its models; a one-token generation for Amazon Bedrock), with or without sentinels. Now it checks only the providers the hank's sentinels name, and none for a hank without sentinels.
- **`noOnlineModelChecks` stops provider health checks too** — With `"noOnlineModelChecks": true` (or `HANKWEAVE_RUNTIME_NO_ONLINE_MODEL_CHECKS=1`), a sentinel's provider is used without asking it anything first, as the setting already promised for providers' model lists. A sentinel's own model calls are unaffected.
- **Tracing runs a pinned `hankweave-trace`** — With `HANKWEAVE_TRACE_BRAINTRUST` or `HANKWEAVE_TRACE_LANGFUSE` set, Hankweave runs `npx hankweave-trace@0.0.7` (`bunx` under Bun) rather than whatever version was published last. `HANKWEAVE_TRACE_BINARY` still replaces the whole command.
- **The npm package installs only what it imports** — `@ai-sdk/amazon-bedrock` is now installed rather than bundled, so it brings the exact `@ai-sdk/anthropic` it was built against; `eta`, `fast-glob`, `lodash.merge`, `micromatch`, `proper-lockfile` and `simple-git`, which the bundle already carries, are no longer installed beside it. `crossws` is 0.4.17 and `srvx` 1.0.8, the pair crossws now asks for, so one srvx is installed instead of two. The CLI bundle is 0.45 MB smaller.
- **The AI SDK packages are pinned to the versions Hankweave is tested with** — `ai` 5.0.295, `@ai-sdk/amazon-bedrock` 3.0.148, `@ai-sdk/anthropic` 2.0.117, `@ai-sdk/google` 2.0.115, `@ai-sdk/groq` 2.0.66 and `@ai-sdk/openai` 2.0.145, exactly. The `^` ranges let a fresh install take newer releases than CI had run (the AI SDK ships features as patch releases), so what you installed could differ from what was tested.
- **The npm package no longer ships its source map** — `dist/index.js.map` (3.6 MB unpacked, about half the download) is left out of the package. Nothing loaded it: the bundle never named it. The build still writes it, and the public release now pins Bun 1.3.14 as the private one does, so a release's map can be rebuilt byte for byte from its tag to read a minified stack trace.

### Fixed
- **Importing the package no longer runs the CLI** — `import "@southbridgeai/hankweave"` in Node ran Hankweave's command line and exited the process. The package has no main entry any more: run it with `npx hankweave`, and import `./schemas` and `./types`.
- **The npm bundle carries each module once** — Bun's Node build put 13 of the entry's modules in the bundle twice (two `GitMissingError` classes, so an `instanceof` check could miss), because `server/index.ts` began with a `#!/usr/bin/env bun` line. The line is gone, and the build now fails if its source map names any module twice.
- **A remote hank URL is matched by its host** — `https://evil.example/github.com/org/repo` was taken for a GitHub hank and cloned from evil.example. Hankweave now compares the URL's host with github.com, gitlab.com and bitbucket.org.
- **models.dev is credited** — The bundled models.dev catalog snapshot is listed in `THIRD_PARTY_LICENSES` with models.dev's MIT licence.

## [0.14.0] - 2026-12-03

### Upgrading from 0.13

0.14 makes Hankweave plain Apache-2.0, removes telemetry and the welcome wizard, and runs every codon on the embedded pi agent (or on omp). What that means for existing hanks, runs and commands:

- **Hanks naming `anthropic/claude-*` still validate and run**, now on pi: with `ANTHROPIC_API_KEY` (recommended), Bedrock, or your own pi login. Claude Code comes back as an optional harness in a later release.
- **Tools on Anthropic models are pi's built-in set** (`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`): no Claude Code subagents, web tools, MCP servers or hooks.
- **An execution paused inside a Claude Agent SDK session is refused at startup**: finish it with 0.13.x, or start fresh with `--new`.
- **`--proxy`, `--without-proxy`, `--anthropic-base-url` and a `telemetry` block in `hankweave.json` are accepted with a deprecation warning and ignored.** 0.15 rejects them: remove them now.
- **`claudePid`, `claudeLogPath` and `claudeSessionId` in `state.json` keep their names** for now.
- **Bare `hankweave` prints the help**, and `hankweave --init` scaffolds a hank without asking anything.
- **Nothing is collected.** Hankweave sends no telemetry; an existing `~/.hankweave/telemetry.json` is left alone and never read.
- **The licence is Apache-2.0 alone.** `NOTICE` no longer attaches Southbridge's terms of service.

Dependencies removed: `@anthropic-ai/claude-agent-sdk` with its eight native packages (`@anthropic-ai/claude-agent-sdk-darwin-arm64`, `-darwin-x64`, `-linux-arm64`, `-linux-arm64-musl`, `-linux-x64`, `-linux-x64-musl`, `-win32-arm64`, `-win32-x64`), `posthog-node`, and `@clack/prompts`.

### Removed
- **BREAKING: the Claude Agent SDK runtime is gone.** `@anthropic-ai/claude-agent-sdk` is no longer a dependency, no native `claude` binary is embedded in or extracted by the standalone executable (the release build is Bun's own compile build, `Bun.build({ compile })` in `scripts/build-executable.ts`; the cross-platform SDK-binary install step and `scripts/install-cross-platform-binaries.ts` are deleted), and the Anthropic Agents SDK section of `NOTICE` is removed — hankweave carries no commercial-terms notice. Claude Code's extras (its tool set, subagents, MCP servers, hooks) are planned to return in 0.15 through Claude Code itself, run as an optional external harness over the Agent Client Protocol; nothing of Claude Code ships in hankweave
- `HW_INTERNAL_CLAUDE_LEGACY_AUTH` (the Claude Code Keychain login trust) and the test manifest's `needsRawAnthropicKey` flag
- The LLM proxy: the `withoutProxy` / `anthropicBaseUrl` runtime-config fields (and their `HANKWEAVE_RUNTIME_WITHOUT_PROXY` / `HANKWEAVE_RUNTIME_ANTHROPIC_BASE_URL` spellings), `proxyPort` in the attach discovery metadata and the `server.ready` event, and the proxy-only Anthropic API request schemas. Its flags, `--proxy`, `--without-proxy` and `--anthropic-base-url <url>`, are still accepted in 0.14 with a deprecation warning and change nothing; 0.15 rejects them as unknown arguments
- **The Terms of Service rider.** `NOTICE` no longer says that using Hankweave means agreeing to Southbridge's terms of service (with its competition, managed-service and content-licence clauses). Hankweave is licensed under Apache-2.0 alone; Southbridge's terms cover its hosted services, not this software. The private `package.json`'s `homepage`, which pointed at the terms page, now points at the public repository
- `external-docs/claude-code-sdk.md`, `external-docs/claude-code-cli.md`, and the stale prebuilt `shims/pi/` bundle

### Changed
- **Hankweave no longer collects telemetry** — the PostHog usage events, error tracking, the first-run notice and the wizard's telemetry prompt are gone, along with the `posthog-node` dependency. Nothing is sent to `hw-telemetry.southbridge.ai` any more.
  - `HANKWEAVE_TELEMETRY`, `HANKWEAVE_TELEMETRY_DEBUG`, `HANKWEAVE_TELEMETRY_ENDPOINT` and `DO_NOT_TRACK` are ignored.
  - A `telemetry` block in `hankweave.json` still loads, with a deprecation warning, and is ignored. **0.15 will reject it** as an unknown key, so remove it now.
  - An existing `~/.hankweave/telemetry.json` (or `$HANKWEAVE_CACHE_DIR/telemetry.json`) is left untouched and never read again; delete it if you like.
  - The one-time "drop a star" note after a first successful run is gone too: it recorded itself in `telemetry.json`.
  - Before the runtime starts, an uncaught exception or unhandled rejection now ends the process with its error. The telemetry module's global handlers used to swallow these silently.
- **BREAKING: every codon runs on the embedded pi SDK.** Anthropic and Anthropic-on-Bedrock models no longer route to the Claude Agent SDK; there is one runtime, one code path for auth, idle timeouts, self-tests, session storage and error classification. Consequences, stated plainly:
  - Tool set: pi's `read, bash, edit, write, grep, find, ls` — no Claude Code subagents, TodoWrite, WebFetch/WebSearch, NotebookEdit or skills; no MCP servers from `~/.claude/settings.json`; no user hooks. Project `AGENTS.md` / `CLAUDE.md` under the agent root are loaded by pi
  - Anthropic auth: `ANTHROPIC_API_KEY` (recommended), `ANTHROPIC_OAUTH_TOKEN` / `ANTHROPIC_AUTH_TOKEN`, or a pi OAuth login read from pi's credential store (`pi` → `/login`, or `npx @earendil-works/pi-ai login anthropic`). pi does **not** read Claude Code's Keychain login; subscription users log in through pi once. The credential preflight (startup self-test and codon launch) now goes through pi's own auth resolution, so a pi-store credential passes for every credential-enforced provider, and the self-test names the source it found
  - Anthropic-on-Bedrock runs on pi's `amazon-bedrock` provider (what `pi/amazon-bedrock/…` always did). pi's Bedrock chain sees env markers only — `AWS_BEARER_TOKEN_BEDROCK`, `AWS_PROFILE`, key pair, ECS, IRSA — not EC2/IMDS instance roles or an unnamed default profile; `CLAUDE_CODE_SKIP_BEDROCK_AUTH` and `awsAuthRefresh` settings no longer apply
  - Idle timeout: one built-in default of 120s for every provider (the SDK's 180s is not carried forward; the busy-step floor stays 300s); `shimIdleTimeout` overrides it as before
  - Cost accounting: summed per-message usage priced from the model catalog; no SDK `modelUsage` breakdown
  - Session artifacts: `log-<id>-pi.jsonl` and `.hankweave/logs/pi-sessions/`; sessions are not resumable across the switch (see the upgrade note below)
  - The startup banner reports the pi runtime version instead of the SDK line
- Model validation: every codon model is confirmed by Pi (its catalog, refreshed from pi.dev on a miss), including `anthropic/…` and `amazon-bedrock/anthropic.…` models. The Claude Agent SDK model check from 0.13.0 (hankweave's catalog, then Anthropic's `GET /v1/models/<id>`) is gone with the harness; a new Anthropic model Pi's catalog lacks is adopted from hankweave's catalog like any other provider's, or declared in a `models` block
- The `pi/<provider>/<model>` spelling stays and means "run this `<provider>/<model>` on pi". It retains the explicit pi runner choice as `harnessOverride: "pi"` in new and restored plans, preserving that intent when additional runners are introduced
- **Upgrade note for in-flight 0.13 executions:** a plan re-validates without migration, but a pending `continueFromPrevious` codon whose predecessor ran on the removed SDK cannot continue — its session lives in `.hankweave/logs/claude-sessions/` in the SDK's own format. Resuming such an execution is refused at startup with `Execution <id> has a continuation from a codon that ran on the removed Claude Agent SDK; finish it with hankweave 0.13.x or start a new execution (--new)`. There is no automatic fallback to a fresh session: that would silently drop the conversation history the hank author asked to keep. Executions with no pending continuation, or whose continuations are from pi codons, resume normally
- The harness seam is now a type: `server/harness/process-manager.ts` exports `interface ProcessManager` (exactly the members `CodonRunner` uses) implemented by `PiSdkManager`, `OmpRpcManager` and `ReplayProcessManager`, pinned by `tests/integration/process-manager-contract.test.ts`; the per-codon JSONL log stays the only data contract between a harness and the rest of the system. The harness lives under `server/harness/`, and `server/harness/index.ts` is the only import path the rest of `server/` uses (kept by `tests/unit/harness-boundary.test.ts`); `harness/dispatch.ts` is the one place that names a concrete manager. The pi and omp managers share one `AttemptLedger` (`server/harness/attempt-ledger.ts`) for what pi's events mean to an attempt: the codon-log records, the busy/idle activity the idle watchdog reads, the failure verdict, cumulative usage and the terminal result
- The codon-log parser is internal to the harness: each process manager owns the `CodonLogParser` for the log it writes, starts it when it opens the log, and delivers records to `CodonRunner` as a `message` event on the `ProcessManager` seam (`flushLog()` drains on demand, `dispose()` stops the tail and closes the log). `server/harness/index.ts` no longer exports the parser, `spawn()` takes no `logPath`, and `TIMEOUTS.LOG_PARSER_DELAY_MS` is gone — the runner never constructs, starts, or stops a parser
- Removed log polling options and flush APIs from the harness and the runtime completion drain. Managers take `logPath` directly; completion still waits for queued state transitions and file tracking. Removed the obsolete `logParsingInterval` configuration key and `HANKWEAVE_RUNTIME_LOG_PARSING_INTERVAL` environment override.
- Pi and replay deliver validated codon messages directly after recording them, without polling their logs. Completion and SDK crash notifications wait for pending recording and delivery; disposal prevents late messages, and recording failures are reported as local errors. Replay preserves source lines and extension boundaries and no longer adds a parser catch-up delay after each result. Context exhaustion is tracked incrementally from validated, successfully recorded messages, so detection no longer rereads the log; append-mode extensions retain the flag. Session establishment is also owned by the shared process manager and exposed through `getSessionEstablished()`, replacing the runner’s duplicate flag. Successfully recorded system messages (init or compaction boundary) establish the session; fresh logs reset the flag, while extensions and disposal retain it
- Test manifest: `e2e-sdk-session` is now `e2e-pi-session` (pi half only, `CODEX_AUTH_JSON`); new local-only `e2e-anthropic-oauth-session` (`HW_TEST_ANTHROPIC_OAUTH=1`) runs Anthropic codons with no API key from a pi OAuth login and from `ANTHROPIC_OAUTH_TOKEN` in `codon.env`, each as a fresh + continuation pair; `ANTHROPIC_OAUTH_TOKEN` / `ANTHROPIC_AUTH_TOKEN` join the provider-key scrub list. The Bedrock acceptance hank keeps its three codons (the unprefixed Anthropic-on-Bedrock codon now also runs on pi). The marathon tier is retired: context exhaustion reaches the real boundary in seconds through prompt-file injection and runs in `e2e-live` (`tests/e2e/context-exhaustion-e2e.test.ts`, gated on `CODEX_AUTH_JSON`)
- **Naming cleanup (spec 71 PR B):** names that said "Claude" but meant the runtime-agnostic codon log are renamed. Per-codon logs in a run folder are now `<codonId>-codon.log` (was `-claude.log`; executions recorded before this version keep their old filenames — the path is stored in state and replay resolves it from there). Internally: `server/claude-log-parser.ts` → `codon-log-parser.ts` (`CodonLogParser`), `server/types/claude-session-schema.ts` → `codon-log-schema.ts` (the public `@southbridgeai/hankweave/schemas` subpath is unchanged), `ClaudeLogMessage`/`ClaudeMessageId` → `CodonLogMessage`/`CodonMessageId` (neither was publicly exported, so no alias is kept), `ShimSelfTestResult`/`shimSelfTests` → `RunnerSelfTestResult`/`runnerSelfTests`, `scripts/analyze-claude-log.ts` → `analyze-codon-log.ts`, the parser fixtures move to `tests/test-data/codon-logs/`. The persisted `claudePid` / `claudeLogPath` / `claudeSessionId` fields and `shimIdleTimeout` keep their names (state format + public types); their comments now say what they hold
- **Bare `hankweave` prints the help text** — running `hankweave` with no arguments now prints the same help as `--help` and exits 0, instead of opening the interactive welcome wizard. The wizard, its animated tesseract splash screen, and the `@clack/prompts` dependency are removed. With it go the wizard-only harness exports (`resolveProviderApiKey`, `PiHarness.checkProviderAuth`)
- **`hankweave --cleanup` never waits on a prompt without a terminal.** Without `--yes`, and with no terminal to ask on (a pipe, CI, `--headless` scripts, a closed stdin), it now refuses, removes nothing, says to rerun with `--yes`, and exits 1. It used to wait on stdin for a y/N that could never come
- **`hankweave --init` is a plain scaffold whose hank names pi for every codon** — every codon in the generated `hank.json` uses the `pi/<provider>/<model>` spelling (the first Haiku codon was `anthropic/claude-haiku-4-5`). The generated `README.md` lists the key or login each codon needs, with no Claude Code credentials, and shows `hankweave --validate hank.json ./data` and `hankweave hank.json ./data` instead of a bare `npx hankweave`. `--init` never prompts

### Added
- **Codons on omp.** With `HANKWEAVE_OMP` naming an omp (oh-my-pi) binary, every live codon runs on that omp over its RPC mode (`server/harness/omp/`), one `omp --mode rpc` process per attempt, instead of on the embedded pi SDK; model validation asks it what it runs (`omp models --json`). Hanks keep their `pi/<provider>/<model>` spelling, and `<id>-high` / `<id>-xhigh` run the base model at that thinking level. omp runs with its host's models, keys and logins, without skills, extensions or rules, approving its own tools, with compaction only when the codon's `autoCompact` asks; its sessions live in `.hankweave/logs/omp-sessions`, so continuations and extensions resume them. Its tool set is omp's defaults, not pi's seven. The startup banner names the runtime (`Runtime → omp <binary>`)
- **Builds without pi.** `bun scripts/build-bundle.ts <out.js> --without-pi` (or `scripts/build-executable.ts … --without-pi`) leaves out the embedded pi and every provider SDK it loads (a 4.9 MB bundle instead of 13.8 MB with pi 1.7.0) and fails if anything past `server/harness/pi/index.ts` would bring pi in; its codons run only on omp, and with no `HANKWEAVE_OMP` a run refuses before it starts. A bundle built with the build constants reports its version, and hankweave drops `BUN_BE_BUN` as it starts, so a compiled host that ran it as Bun doesn't turn omp into Bun
- **`LICENSE` and `NOTICE` ship everywhere.** The Apache-2.0 text is now `LICENSE` at the root (was `LICENSE.md`, and a second copy in `public-release-files/`), with `NOTICE` beside it, in both the private and the public tree; `package.json` declares `"license": "Apache-2.0"` and lists `NOTICE` in `files`, so the npm package carries it (npm adds `LICENSE` on its own). `NOTICE` holds Southbridge's copyright line and says where the third-party licences are
- **`THIRD_PARTY_LICENSES`, generated from what each build carries.** `scripts/third-party-licenses.ts` reads the build's Bun metafile, so the list is the packages the build actually inlined, not `package.json`: `bun run build` writes `dist/THIRD_PARTY_LICENSES` (38 packages today; pi, the AI SDK, undici, crossws and srvx stay external and are installed by npm with their own licences), and `scripts/build-executable.ts` writes `releases/THIRD_PARTY_LICENSES` beside the binary (140 packages with pi, plus the Bun runtime, whose `LICENSE.md` names its LGPL-2 JavaScriptCore). Each package's licence and notice files are copied word for word; a package that publishes none gets the standard MIT or Apache-2.0 text it declares, and any other licence without a file fails the build. The release workflows check that all five platforms' lists agree and attach `THIRD_PARTY_LICENSES`, `LICENSE` and `NOTICE` to the GitHub release
- Result records carry the harness's own context-overflow verdict, `context_overflow: true`, taken from the embedded pi agent's overflow detector (the provider's rejection wording, for every provider pi supports). `isContextExceeded` now recognises exhaustion only from that stamp or an automatic `compact_boundary`; its own list of provider wordings is gone, so logs recorded before the field existed no longer terminate a `terminateOn: contextExceeded` loop on an overflow result. Live-verified against the OpenAI Codex route, whose "exceeds the context window" rejection the old wording list had never seen
- `tests/e2e/codon-runtimes-e2e.test.ts` (suite `e2e-codon-runtimes`, e2e-offline): the same two-codon hank through the real headless CLI on the embedded pi and on omp (`HANKWEAVE_OMP`), keyless against a scripted local mock that drives each runtime's own write/read/edit tools. It checks the run, the edit on disk, `file.updated` (created, then modified), a `continue-previous` codon resuming its session, the codon log's tool names and usage, and that the two runtimes agree. The omp half runs when `HANKWEAVE_TEST_OMP` names an omp binary and reports as skipped otherwise
- CI installs a pinned omp release (`.github/actions/setup-omp`, v18.22.2, SHA-256 pinned per platform) on the ubuntu and macos test legs, so the ProcessManager contract's omp driver and `e2e-codon-runtimes` run there instead of skipping

### Changed (dependency refresh)
- Updated the pi packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`) 0.99.2 → 1.7.0, with every pi sibling package (`pi-agent-core`, `pi-codemode`, `pi-mcp`, `pi-schema`, `pi-telemetry`, `pi-tui`) resolving to 1.7.0. Nothing in hankweave touches the upstream breaking changes (1.0: the Azure provider id `azure-openai-responses` → `azure`, provider stream functions must return an `AssistantMessageEventStream`; 1.2: extension `before_agent_start` / `sendMessage` semantics and the theme schema URL; 1.5: tool-argument validation on `@earendil-works/pi-schema`, pi-ai no longer re-exporting TypeBox, `GrepOperations.readFile` no longer called for context lines; 1.6: extension `render()` returns `readonly string[]`; 1.6.1: `showCacheMissNotices` replaced by per-notice settings; 1.7: pi's install telemetry and `PI_TELEMETRY` removed). Two upstream changes reach codons: pi's `find` tool now matches path patterns relative to the search directory (`src/*.ts` no longer matches `pkg/src/a.ts`; use `**/src/*.ts`), and more transient provider failures (`ECONNRESET`, "Connection closed.", Cloudflare 525, streams ending in `finish_reason: "error"`) are retried by pi itself. The pins must track pi's sibling packages: pi-coding-agent depends on them by caret range, so a lockfile-free install (npx) of 1.1.0 pulled `@earendil-works/pi-codemode` 1.4.0 and crashed at startup on its removed `MCP_TYPESCRIPT_PREAMBLE` export. pi 1.2.0 dropped the `@earendil-works/chord` dependency. pi 1.0.1 stopped shipping an npm-shrinkwrap, so the lockfile no longer carries pi's transitive `@modelcontextprotocol/sdk` tree. 1.1.0 adds `anthropic/claude-haiku-5-5` to the pi catalog, and the `openai/gpt-daybreak-*` ids that the 0.87.1 catalog rejected at the startup `model_catalog` check now resolve; 1.6.0 adds GPT-6.2 Astra and Sol on `openai`, `azure` and `openai-codex`

### Fixed
- omp codons: model validation's provider check (`OmpModelCheck.runs`/`providers`/`offlineRow`) asked omp under the raw process environment while the model check and the codons used the `HANKWEAVE_` overlay, so an omp configured through the overlay (`HANKWEAVE_HOME`) had its models refused as "not a provider hankweave can run"
- omp codons: an edit made with omp's hashline `edit` tool never reached `file.updated` (its patch names files in `[PATH#TAG]` headers, with no path argument). The omp harness now records the files a patch names as the call's `file_paths`, and the file tracker emits one `file.updated` per watched file an edit names
- omp codons: a `Write` that created a watched file was journaled as `modified`, since omp runs the tool before its call reaches hankweave and the file is already on disk. A watched file the codon has not seen (absent at its start, untouched by its tool calls), holding exactly what the Write carries, is now journaled as `created`
- The ProcessManager contract's omp driver wrote its mock `models.yml` to `~/.omp/agent`, which a build with its own profile (Langton's omp: `~/.omp/profiles/langton/agent`) never reads, so all six omp cases failed. It now asks omp (`omp config path`) and refuses a folder outside the test's home
- omp codons: a codon force-killed before omp answered its `prompt` request left the idle watchdog running, and it fired an unhandled `IdleTimeoutError` one idle limit later (in a test run, charged to whatever test ran then). Ending an attempt now settles every request still waiting on omp
- Cancellation: a codon killed while its pi prompt didn't settle after the abort now finishes its log within the grace period instead of hanging, with no late second exit; a kill during session setup waits for the setup to settle first; and a write to an already-closed codon log is rejected asynchronously instead of throwing past the recorder
- Windows: the compiled `.exe` ran nothing (every command exited 0 without output), because a Windows executable built with `Bun.build({ compile })` reports `import.meta.main` false (oven-sh/bun#48689: `import.meta.path` uses `\`, `Bun.main` `/`); the entry check now compares the two with the separators made alike. The build-without-pi check also refused omp's imports of pi's shared modules on Windows, where a resolved path uses `\`

## [0.13.4] - 2026-11-17

### Added
- 

### Changed
- 

### Fixed
- 

## [0.13.3] - 2026-11-17

### Added
- 

### Changed
- 

### Fixed
- **Documentation links pointed at an unregistered domain** — the JSON schema descriptions and the first-run telemetry notice linked to `hankweave.dev` and `docs.hankweave.dev`, which do not resolve and are not Southbridge's. They now link to `hankweave.com`, which redirects to the documentation site.
- **The `hank.json` schema linked to the `hankweave.json` reference** — its description pointed at `/reference/configuration`, which the docs site redirects to the `hankweave.json` page. It now links to `/reference/hank-json`.

## [0.13.2] - 2026-10-23

### Added
- 

### Changed
- 

### Fixed
- **A model newer than the cached models.dev catalog was rejected until some other run refreshed the cache** — models.dev was only refreshed in the background, which `--validate` never starts and which a run that fails validation exits before finishing, so on a fresh machine (or a cache older than the model) a new model failed every time. When a harness does not know a model and the models.dev cache is missing or more than six hours old, startup now refreshes models.dev once (bounded) and checks that model again. `noOnlineModelChecks` still turns this off.

## [0.13.1] - 2026-10-22

### Added
- 

### Changed
- 

### Fixed
- **Published package crashed at startup with `SyntaxError: ... does not provide an export named 'getModelCapabilities'`** — 0.13.0's bundle contained `@ai-sdk/amazon-bedrock` 3.0.141 instead of the locked 3.0.114, because the Deno cross-runtime tests re-resolved `node_modules` (ignoring `bun.lock`) before the publish build. That Bedrock version needs `@ai-sdk/anthropic` 2.0.104+, but the declared range is `^2.0.94`, so installs that resolved an older Anthropic failed. The Deno tests now use the lockfile's `node_modules` (`--node-modules-dir=manual`), and the release workflow reinstalls from the lockfile right before `npm publish`. Workaround for 0.13.0: override `@ai-sdk/anthropic` to `2.0.110`.

## [0.13.0] - 2026-10-22

### Added
- **Runtime model catalog: new models run without a hankweave release** — a model is accepted once the harness that runs it confirms it (see the BREAKING entry under Changed), and priced and described from a catalog: the bundled models.dev snapshot, a cached copy of the live models.dev catalog (refreshed in the background), LiteLLM prices, a reviewed overlay of corrections that ships with each release, the user's own `models` blocks, and, for a model none of those lists, the harness's own row (Pi's catalog). Hosts contacted: `models.dev` and `raw.githubusercontent.com` (LiteLLM's price list) in the background when their cached copies are more than six hours old, `pi.dev` for pi's catalog (on a miss, bounded, and in the background), and, only for an Anthropic id the catalog lacks, Anthropic's `GET /v1/models/<id>` with your key (cached 30 days); `noOnlineModelChecks` turns all of it off. Cache lives in `~/.hankweave/model-catalog/` (`HANKWEAVE_MODEL_CATALOG_DIR` to move it). See `intermediates/70-model-catalog/spec.md` and `intermediates/72-harness-first-models/plan.md`.
- **`models` blocks in `hank.json` and `hankweave.json`** — declare a model no catalog source knows yet, or correct a known model's price and limits: `{ "id": "anthropic/claude-sonnet-6", "basedOn": "anthropic/claude-sonnet-5-5", "cost": { "input": 3, "output": 15 } }`. A declared `cost` is what budgets use and what the run records, even for a model the harness prices itself; a cache rate it omits keeps the `basedOn` (or catalog) record's. An entry for a model already in the catalog may give just its `cost`, and keeps the record's confidence. An entry must name a provider the catalog lists (declare models reached through `openai-codex` as `openai/…`). A declared model Pi's catalog lacks is added to Pi's catalog for the run from its newest sibling. `hankweave.json` entries win over the hank's. Replaces the compiled-in `models-custom-data.json`.
- **Model provenance** — `--validate` and the startup summary print a Models table (spelling → model, harness, confidence, price, source, and what confirmed the harness can run it: `catalog`, `pi catalog`, `pi.dev`, `anthropic GET /v1/models`, `adopted from <sibling>`), and the journal records an `info` event when a codon's model is provisional or user-defined, or its price is unknown, disputed (LiteLLM lists it more than 5% higher; budgets use the higher rate), or declared (a `models` block or overlay correction). Provenance is persisted with the model in the execution plan, so a resumed run prices exactly as it was validated.
- **Model overlay** (`server/llm/internal/model-overlay.json`) — reviewed price and limit corrections, each citing a source. No name data: no aliases, no retirements. It ships inside each release; nothing downloads a newer copy. Seeded with DeepSeek's published peak rates for Flash and V4 Pro.
- **`scripts/verify-models.ts`** — probes models with real keys (reply, priced usage, tool call, forced tool choice, image input; `--codon` adds one real hankweave codon, `--context-probe` a near-limit prompt) and proposes limit corrections for the overlay. Replaces `scripts/e2e/test-new-models.ts`.
- **`budget.unpricedModels` in `hankweave.json`** — `"estimate"` (default) counts an unpriced model's tokens at a flagged ceiling (the highest price among its siblings, those released in the last year first); `"refuse"` fails validation instead.
- **`noOnlineModelChecks` in `hankweave.json`** (or `HANKWEAVE_RUNTIME_NO_ONLINE_MODEL_CHECKS=1`) — stops Hankweave looking models up online (models.dev, LiteLLM prices, pi.dev, providers' model lists); the model catalog then uses the bundled data plus its cache. Calls to the models themselves are unaffected. The test runner sets it for every suite.
- **`bun scripts/release.ts <bump> --refresh-models`** — refreshes the bundled snapshot (the offline floor) as its own commit at release time.

### Changed
- **BREAKING: every model is a fully qualified `<provider>/<model>` id, confirmed by its harness before anything else** — written exactly as the harness that runs it knows it, case-sensitive; trim is the only normalisation. Gone: shortcuts (`sonnet`, `opus`, `haiku`, `fable`, `gemini-flash`, `gemini-pro`, `gpt-5.6`), bare ids (`claude-sonnet-5-5`, `gpt-5.2`), provider aliases (`zhipuai/…` and `z-ai/…` for `zai/…`, `moonshot/…`), `opencode/` and `moonshotai/` rerouting, overlay aliases and retirements, and `pi/…` passthroughs no catalog confirms. Every place a model is written is checked — `hank[].model` (loops included), `overrides.model`, `hankweave.json` `model`, `--model`, `HANKWEAVE_RUNTIME_MODEL`, and sentinel models — and a rejected name says what was written, the rule, and ids to copy (`'sonnet' is not a model id; model shortcuts were removed. The newest Anthropic Sonnet is anthropic/claude-sonnet-5-5.`). Validation order: the name (offline); then the harness that would run it — the Claude Agent SDK for `anthropic` and Anthropic-family `amazon-bedrock` ids, Pi for every provider Pi has (its built-ins plus your `~/.pi/agent/models.json`), the AI SDK for sentinels — confirms it can, credentials included (Pi asks its own auth resolution for every provider, so a ChatGPT login or a key only in a codon's `env` block counts); only then is the model priced from the catalog. A provider no harness runs (the ~200 resellers models.dev lists that no harness has a client for) is rejected by name with providers listing the same id. Shadowed overrides (e.g. a `hankweave.json` model under `--model`) are checked by name only. Replay, `--cleanup`, `hankweave pack` and bundle verification check names and catalog membership only — no credentials, no network. Migration: `sonnet` → `anthropic/claude-sonnet-5-5`, `haiku` → `anthropic/claude-haiku-4-5`, `gpt-5.6` → `openai/gpt-5.6-sol` (or `openai-codex/gpt-5.6-sol` on a ChatGPT login), `zhipuai/glm-5.2` → `zai/glm-5.2`, `kimi-k3` → `moonshotai/kimi-k3` (now runs on Pi's own `moonshotai` client: set `MOONSHOT_API_KEY`) or `openrouter/moonshotai/kimi-k3`. `opencode/<id>` now means OpenCode Zen's model (Pi's `opencode` provider, `OPENCODE_API_KEY`), no longer a rewrite to `pi/…`. Sentinels whose provider has no credentials are still skipped, not fatal.
- **Pi reads a hankweave-owned model store** — pi's pi.dev catalog overlay is refreshed in the background into `~/.hankweave/model-catalog/pi-models-store.json`, so a standalone `pi` run no longer changes which models hankweave accepts. Each run reads its own copy of that store, taken at startup, so the prices and limits pi reports cannot change between codons; the background refresh updates the shared store for the next run, and a shared store left truncated by a killed process is reset instead of blocking every later refresh. A model pi's catalog lacks but hankweave's knows is added for the run from its newest same-family sibling in pi's catalog; the user's `~/.pi/agent/models.json` is merged in, never modified.
- **Provider health checks list models instead of generating text** — sentinel health checks for Anthropic, OpenAI, Google, DeepSeek, and Groq call the model-list API (free, no pinned model id); Bedrock keeps its one-token generation check.
- **Dollar budgets see unpriced and zero-priced models** — the preflight warning now covers run-wide budgets from `hankweave.json` and `--max-cost`, reports the ceiling estimate for an unpriced model, and warns when a model's price is $0, whether models.dev lists it that way or LiteLLM supplies it.
- Updated `@anthropic-ai/claude-agent-sdk` 0.3.267 → 0.3.284 (extraction cache key bumped to match), the pi packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`) 0.85.1 → 0.87.1 (pi shim bundle rebuilt against 0.87.1; 0.87.1 adds GPT-6 Luna and GPT-6 Sol to the pi model catalog), and the codex shim's `@openai/codex-sdk` 0.153.4 → 0.159.0 (shim rebuilt; `CODEX_SDK_VERSION` cache key stamped 0.159.0). pi-ai 0.87.1 makes provider-level `stream()` take a normalized transcript context, so `scripts/verify-codex-auth.ts` now wraps its request in `normalizeContext()`. pi-ai 0.87.1 also drops the DeepSeek catalog entry `deepseek-v4-flash` in favour of `deepseek-flash` (DeepSeek V4.1 Flash); DeepSeek has retired the V4 Flash model and serves the legacy name as V4.1 Flash at Flash pricing, so hanks should use `deepseek/deepseek-flash`; `deepseek/deepseek-v4-flash` still runs (models.dev lists it, so hankweave adds it to pi's catalog from `deepseek-flash`), priced at models.dev's V4 Flash rate. The keyless test fixtures, the pi/registry unit tests, the `/bench` model table, and the DeepSeek LLM-proxy health-check model all moved to `deepseek-flash`
- Updated model data — refreshed `models-dev-data.json` from models.dev (213 → 232 providers, 7,436 → 8,902 models). New first-party models include `anthropic/claude-opus-5-5` (Claude Opus 5.5), `anthropic/claude-sonnet-5-5` (Claude Sonnet 5.5), `anthropic/claude-haiku-5-5` (Claude Haiku 5.5; note Anthropic prices prompts over 100k tokens at five times the listed rate, which no catalog source carries), `openai/gpt-6-luna` (GPT-6 Luna), `openai/gpt-6-sol` (GPT-6 Sol), `openai/gpt-6.1-sol`, `openai/gpt-daybreak-blue-latest` (Daybreak Blue), `openai/gpt-daybreak-red-latest` (Daybreak Red), `google/gemini-4-argon` and several Mistral ids. The Daybreak ids are not in the pi 0.87.1 model catalog yet; hankweave adds them to pi's catalog for the run (from pi.dev's catalog, or offline as a row copied from `gpt-6-luna`; see "Pi reads a hankweave-owned model store"), so Pi confirms them at startup. models.dev also repriced the regional Bedrock Anthropic entries (`us.`/`eu.`/`au.`/`jp.` Sonnet 4.6 and Haiku 4.5 now carry the 10% regional premium, e.g. `us.anthropic.claude-haiku-4-5-20251001-v1:0` 1/5 → 1.1/5.5 per MTok), which the cost tracker picks up from the registry, and now carries `family` fields for the DeepSeek rows. A new unit test (`tests/unit/published-prices.test.ts`) checks the snapshot's rates for the models hanks and tests run against the rates copied from each provider's own pricing page
- Stopped rebuilding `shims/` in model bumps (nothing loads them; kept as reference per #171), removed the unused `models-custom-data.json` and `models-dev-data.backup.json`, and the unreachable `MODEL_SHORTNAMES` table in the pi manager.
- Removed the runtime PID file; ownership uses only the in-directory `proper-lockfile` lease. Attach port discovery uses `execution-meta.json` under `runtime.port`; use `--port` to attach to older runtimes. Run recovery uses persisted execution state.
- **Runtime ownership is acquired once at each command boundary.** The command acquires a `RuntimeLock` before setup and releases it after finalization. Runtime startup, journal maintenance, auto-restore, and cleanup share this API; run recovery and attachment metadata are separate.
- **Runtime exclusion uses a `proper-lockfile` lease** at `<execution-directory>/.hankweave-runtime.lock`, without a native dependency. All commands use a fixed 60-second stale timeout and 5-second heartbeat interval to leave headroom for synchronous work and ensure consistent takeover decisions; there is no config, environment, or CLI override. Runtime startup retries acquisition for up to 70 seconds so a supervised relaunch can reclaim an abandoned lease once it expires; cleanup and journal maintenance fail promptly on a fresh lease. Graceful shutdown releases ownership after writers drain. See [recovery behavior](README.md#recovering-an-interrupted-execution).
- Ownership is cooperative: paused live owners can lose an expired lease and terminate immediately on detecting that loss. Old PID markers are ignored. Concurrent old/new locking implementations are unsupported.

### Fixed
- **Startup errors print once** — a failed start (an invalid hank, a rejected model) printed its message, then repeated it at the top of the stack trace; the trace now holds only the stack frames.
- **Claude Code's guessed price for models it does not know** — the pinned CLI bills an unrecognized model at its default model's rate and marks the usage `costBasis: "unknown"`; such entries are now re-priced from the model catalog, and the CLI's `[claude-code:unrecognized_model]` signal is logged.
- **One malformed model row no longer empties the registry** — model data is validated row by row, in the bundled snapshot, the cache, and the `fetch-models-dev` script.
- **`pi/<provider>/<model>` takes capabilities and price from that exact model** — it used to borrow them from a fuzzy neighbour (`pi/amazon-bedrock/us.anthropic.claude-haiku-4-5-…` was budgeted as an EU Opus 4.5).
- **A hank's `overrides` survive a bad codon model during settings resolution** — settings now parse only the `overrides` block, so an unknown codon model can no longer silently drop the hank's budget and model overrides; remote and bundle summaries likewise no longer validate models before the catalog loads.
- **An invalid `hankweave.json` stops startup with its error** — it was silently ignored, dropping every setting in it, budget ceilings included. Now that model names resolve exactly, a `model` in it that the catalog does not know would otherwise have discarded the whole file.
- **`hankweave pack` accepts the models a run accepts** — it validated models against the bundled snapshot only, so a hank whose model came from its own `models` block or the model cache validated and ran but failed to pack. Pack now checks names against the catalog a run starts from (bundled data, cache, probe results, the hank's own `models` block) and Pi's offline catalog, with no credentials and no network — authors pack without runtime keys — and reports a `models` entry the catalog cannot use as a `models-block` warning.
- `--diet-journal` and `--restore-journal` now fail with `Execution directory not found` on a missing path instead of creating an empty directory tree while acquiring the lease.
- Execution leases now live inside the execution root, so writable executions under read-only parents and containers sharing an execution volume use the same lock. Cleanup preserves the lease until artifact removal finishes and reports when the outer directory must remain. Fresh starts preserve the lease; replay excludes source leases and never cleans an execution after losing ownership.
- Workspace file listing and checkpoint deltas now let every `git ls-files` they spawn finish before reporting a failure. A plain `Promise.all` rejected on the first failing process while its siblings were still running with the work tree as their cwd, so anything that removed the work tree on that failure raced them; on Windows that surfaced as `EBUSY` when deleting the directory (the flaky `file queries fail closed and refuse before initialization` unit test on `windows-latest`)
- Shutdown captures independent trace inputs before journal compression, releases ownership, then uploads asynchronously. Trace configuration checks no longer block lease renewal. Upload output goes to the console after release, and temporary snapshots are cleaned up on completion or failure.
- Startup, journal finalization, and cleanup retain the same lease throughout their protected work. The library reports lease loss through an internal fatal handler that bypasses write-producing shutdown.
- A rejected startup or run renewal cannot queue `RunStarted` without ownership. Interrupted runs are recovered from persisted state, independently of the lock and attachment metadata.
- Cleanup claims ownership for the entire deletion instead of relying on an advisory liveness check. Active leases block deletion; expired leases can be reclaimed.
- In-process run renewal preserves the actual bound server and proxy ports.

## [0.12.0] - 2026-09-18

### Added

- **`hankweave pack` (U2 phase 2)** — packs a hank into a deterministic `.hank` bundle: a zstd-compressed PAX tar containing the hank's complete file closure plus a `hank.lock` (per-member sha256 + mode, per-codon input digests, `bundleHash`). Same source in, byte-identical archive out on one zstd build; `hank.lock` bytes, `bundleHash`, and the uncompressed tar bytes are identical across Bun and Node. Usage: `hankweave pack [hankPathOrDir] [-o out.hank] [--check] [--min-runtime <semver>]` — `--check` lints without writing anything; the default output is `<meta.name>-<meta.version>.hank` in the current directory; a lint always runs first and errors abort before any write. Output groups findings by category and location, then shows a tree of the published bundle with file sizes and executable markers, including when piped. Findings print to stdout; bundle details print to stderr. Color is detected per stream from terminal capability and disabled when redirected. Exit codes: 0 success, 1 lint/pack failure, 2 usage. A sidecar `hank.lock` (byte-identical to the embedded one) is written next to the source `hank.json` after the bundle commits. `tar -tf` reads a `.hank` unchanged. Requires Node ≥22.15 or Bun for zstd (a named error says so otherwise; `--check` works without it).
- `schemas/hank.lock.schema.json` — generated JSON schema for the machine-written lockfile.
- **`requirements.tools`** — hank authors declare the host programs a hank needs as bare names, e.g. `"requirements": { "env": ["DEEPSEEK_API_KEY"], "tools": ["bun", "jq"] }`. The runtime preflight resolves each name on PATH (Node and Bun alike; PATHEXT-aware on Windows) and fails fast with `Missing required tools on PATH: …` before any rig is built, mirroring the existing `requirements.env` check. Names are trimmed; empty names, whitespace, and path separators are rejected at schema time, and `hank.schema.json` documents the field for editors.
- `hankweave pack --no-lock` writes only the bundle, preserving source locks and supporting read-only hank directories. The embedded `hank.lock` is unchanged; help now recommends committing the default sidecar to track packed inputs.
- **Files the ignore rules drop from a `rigSetup` copy are now reported everywhere** — `--validate` and the startup summary warn per copy source (`Copy source "rig": 2 entries excluded by the default ignore rules: rig/app.log, rig/build`), the runtime emits the same line as an info event when the rig is planted, and `hankweave pack` keeps its `ignored-paths` warning; one shared formatter means the three cannot drift. Previously only `pack` said anything, and a prebuilt `dist/` or `*.log` fixture vanished from the workspace without a trace.
- **Run packed bundles directly:** `hankweave my.hank [data]` (also `.tar.zst`) and `--validate` verify every member's bytes and mode against `hank.lock`, recompute `bundleHash`, and enforce `runtime.min` before extraction. Extraction is content-addressed: every invocation of the same bundle lands at `<tmpdir>/hankweave-bundles/<bundleHash>`, reusing the tree when it still packs to the same `bundleHash` (the same closure walk `hankweave pack` runs), re-extracting it otherwise, and recreating it after temp cleanup — so the absolute prompt and rig paths an execution persists in its plan stay valid on resume. Replay uses the recorded extracted path. Verified configs stay byte-identical during run, validation, and replay. Integrity establishes self-consistency, not provenance. Requires Node ≥22.15 or Bun (zstd); Deno reports a clear unsupported-runtime error. Execution metadata is now version `1.2.0`, with `bundleHash` and absolute `bundlePath` for bundle runs only.

### Changed

- **BREAKING: gitignore handling is now git's own, everywhere** — two owners (`server/hank-dir.ts` for the hank source tree, `server/workspace/` for the agent workspace) answer every "which files are here, gitignore respected?" question by asking the real git binary, replacing two divergent hand-rolled interpreters (`copy-ignore.ts` for hank copy trees, `file-resolver.ts` for the agent workspace). Consequences:
  - **Hank copy trees (`rigSetup[].copy.from`), pack, and validation** are governed by ONE rules file — the hank root's `.gitignore` — which replaces the built-in defaults (`node_modules/`, `dist/`, `*.log`, …) when present, even if empty. Defaults apply only when the root file is absent. Scope rules into subfolders with path prefixes (`sub/build/`). A nested `.gitignore` inside a copied tree is now a validation error (`tree-nested-gitignore`, rejected like a symlink, with guidance to merge the rules into the root file); one elsewhere in the hank dir is inert. Verdicts are computed by real git against an immutable single-rules-file mirror in a temp dir (a mid-pack `.gitignore` edit cannot produce a tree judged under mixed rules; a parent repo's rules can never leak into a hank nested inside it), and the root rules file ships in the bundle so an extracted bundle repacks identically (`hank.lock` gains an advisory `ignoreDefaults` fingerprint so future runtimes can warn when built-in defaults drift). Hanks whose copy trees contain nested `.gitignore` files now fail validation instead.
  - **`.git` is always excluded, even when named explicitly** — a ref naming `.git` (directory, worktree/submodule marker file, or any path through one) is now a validation error (`git-metadata`), and `.git` entries inside copy trees are skipped regardless of authored negations.
  - **Workspace listings (checkpoints, file tree, watched files, archive)** run on `git ls-files` against the shadow checkpoint repo: ignored directories are never entered (no more full `node_modules` walks after an agent runs `npm install`), nested `.gitignore` semantics are exact, and rules are re-read live — a `.gitignore` the agent writes mid-run takes effect on the next listing (previously rules were frozen at first touch for the whole run). Contents of a git repo the agent clones into the workspace no longer appear in listings. Mandatory exclusions (`read_only_data_source/`, `rigArchive/`, hankweave state dirs) are enforced in-process and cannot be re-admitted by a workspace `.gitignore` negation; historical checkpoint entries under them are purged.
- **Watched-file matching uses live Git ignore rules** — `Write`/`Edit`/`MultiEdit` tracking now uses the workspace file domain in `server/workspace/`, replacing the cached ignore rules in `UnifiedFileResolver`. Tool-use events and checkpoints share the same fast-glob pattern dialect and live ignore verdict; mandatory exclusions now also cover `rigArchive/` and every `.git` path.
- **BREAKING (corner case)**: a bare data-directory positional literally named `pack` now selects the pack subcommand; write it as `./pack`.
- Pack closure hardening: bundle member names must be portable (no Windows-reserved device names, control characters, trailing dots/spaces, or case-fold collisions — files like `aux.txt` swept in by `copy.from` trees are refused with `non-portable-path`), and closures are bounded by deterministic quotas (1 GiB per member, 2 GiB total, 50k members — `closure-too-large`, refused before reading the oversized file). When `meta` is absent, `hank.lock`'s `name` falls back to `hank-<bundleHash prefix>` (derived from bundle bytes, not the source directory's basename), so identical bytes produce identical locks regardless of where the folder sits; the default bundle *filename* still uses the directory name.
- **`hankweave pack` no longer guesses host tools.** The `tool-dep` lint warning and the `requirements.tools` array in `hank.lock` are gone, along with the shell tokenizer that produced them: it split rig commands on `&&`/`;`/`|` without understanding quotes, redirections, or `$( … )`, so the lock shipped phantom names (`final`, `>`) and missed real dependencies (`jq` inside a substitution). Tool requirements are now what the author declares in `hank.json` (which ships inside the bundle) and are enforced by the runtime, not inferred by pack. The lock's `requirements` object is removed altogether — its `env` copy was redundant with the `hank.json` member, which is the single source of truth for both `env` and `tools`. `bundleHash` is unaffected (the object was never part of the identity payload) and `codonInputs` digests are unchanged too: `requirements.env` still feeds every codon's preimage, so an env-list edit still invalidates every codon.

### Fixed

- Pack default filenames now slug names with spaces or punctuation (for example, `docs-hank page` becomes `docs-hank-page-1.0.0.hank`) while retaining path safety checks. Stale publish-lock warnings now name the dead PID or identify unreadable contents.
- **Checkpoint staging is injection-safe** — files are staged with `--` and `:(literal)` pathspecs, so a file named `--all` or `:(glob)…` can no longer be misread as an option or pathspec magic.
- **Legacy stray `.gitignore` at the execution root is cleaned up** — an older initializer wrote a `rigArchive/` stanza to a location git never read; the stanza is now removed (user content in that file is preserved).
- **Directory names in `checkpointedFiles`/`archiveOnSuccess` now work** — a plain directory name like `"shim"` resolves to the directory's non-ignored contents, as the schema always promised (previously it silently matched nothing).
- **Checkpoints record deletions** — a tracked file the agent deletes is now staged as a removal in the next checkpoint (previously the deletion was never recorded and the file lived in every later snapshot).
- **Shutdown during loop finalization no longer drops remaining iterations** — the next loop iteration is saved to the execution plan even when shutdown interrupts codon finalization, so resuming continues the loop instead of silently skipping its remaining work.
- **Rollback removes new checkpoint-covered files absent from the target** — files created since the target checkpoint are removed even if they were never committed to a checkpoint, provided they belong to the abandoned execution's checkpoint selection. A recovery snapshot preserves their contents before removal; files outside that selection remain untouched.
- **Rig `copy.to` targets are checked consistently during validation and execution** — `--validate` now rejects absolute paths, paths escaping the workspace, and protected destinations such as `.hankweave/` or paths containing `.git`, using the same check as the runtime copy. Invalid targets fail early with the specific reason instead of passing validation and failing during rig setup.

## [0.11.0] - 2026-09-16

### Added
- `--yes` accepted as a long alias for `-y` (#233)
- **Finalize-time journal diet with byte-identical restore** — a finished run's `events.jsonl` can now be shrunk: file bodies ≥ 4 KB move into a per-run content-addressed store (`.hankweave/events/cas/`, zstd -19, each unique body stored once), the remaining pointer journal is compressed whole (`events.jsonl.zst`, zstd -3), and `journal.meta.json` records the original's SHA-256. `hankweave --restore-journal <executionPath>` rebuilds the original journal byte-for-byte, proven against that hash; `hankweave --diet-journal <executionPath>` runs the diet offline. The diet verifies the restore from disk *before* unlinking the original (a crash at any point leaves either the intact original or a complete verified diet — SIGKILL-tested ×25), is idempotent, and only rewrites a line after proving the rewrite inverts to the exact original bytes. Runs at run end by default via `dietOnFinalize` (`HANKWEAVE_RUNTIME_DIET_ON_FINALIZE`, default **on**; set to `false` to opt out), gated on terminal runs. The trace upload (`hankweave-trace`, synchronous) runs first because it reads `events.jsonl` off disk, and the shutdown watchdog is re-armed after it so the diet gets its own 30 s window: shutdown is bounded per phase (cleanup, upload, diet) rather than by one 30 s span, and a slow multi-run trace upload can no longer starve the diet. The runtime **auto-restores** a dieted directory on boot or resume (verified byte-identical; the stale diet pair is pruned, the CAS kept for the next diet's dedup) — interrupt-then-resume just works, and the run re-diets at its next finalize. Damaged diet artifacts still fail the boot rather than running against a hole. Offline readers (`streamAllEvents`, `getAllEvents`, tail/cursor reads) work transparently against dieted directories without restoring. Plan: `intermediates/60-shim-debug-diet/phase-3-finalize-diet.md`
- **Event journal cursor pages** — `IEventStorage.getEventsAfter(cursor, limit)` pages forward through the journal with opaque `(segment, line)` cursors that are stable across restarts. `history.sync` full scans now run through it, and it is the primitive later journal work (segment rotation, resumable sync) builds on. `IEventStorage.close()` flushes and releases the journal on shutdown.

### Changed

- Updated `@anthropic-ai/claude-agent-sdk` 0.3.232 → 0.3.267 (extraction cache key bumped to match), the pi packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`) 0.84.2 → 0.85.1 (pi shim bundle rebuilt against 0.85.1; 0.85.1 adds GPT-6 Astra support), and the codex shim's `@openai/codex-sdk` 0.144.5 → 0.153.4 (shim rebuilt; `CODEX_SDK_VERSION` cache key stamped 0.153.4 — it was stale at 0.144.6)
- Updated model data — refreshed `models-dev-data.json` from models.dev (188 → 213 providers, 6,472 → 7,436 models). New models: `anthropic/claude-fable-5-1` (Claude Fable 5.1, verified end-to-end via the init hank), `google/gemini-3.8-flash` (Gemini 3.8 Flash), `openai/gpt-6-astra` (GPT-6 Astra); `google/gemini-robotics-er-1.6-preview` was removed upstream. `gemini-3.8-flash` is now the most recent Gemini flash entry, so fuzzy queries like `gemini-flash` resolve to it instead of `gemini-flash-latest`
- **BREAKING (behavioral): git is now required.** Checkpoints, rollback, and crash recovery are all built on the shadow git repository, so a host without a runnable `git` used to be silently downgraded — "Git is not available. Checkpointing disabled." in the log, then a run with no save points at all. The CLI now proves `git --version` runs before the execution directory is created, wiped, or copied into, and `HankweaveRuntime.start()` proves it again first thing in boot; either failure is a clear `GitUnavailableError` telling you to install git and put it on PATH, with nothing touched. There is no opt-out: checkpoints are not optional, so neither is git.
- **BREAKING (schema): `file.updated` carries fingerprints, never file bodies** — every `file.updated` event (journal and WebSocket broadcast alike) now carries `sha256` (hex hash of the body's UTF-8 text), `bytes`, and `source` (`{kind: "tool_use", toolUseId}` for a file tool call, `{kind: "codon-start"}` for the tracker's initial snapshot) instead of an inline `content` body. The change's bytes live in the `assistant.action` receipt the `source.toolUseId` joins to — Write bodies and Edit `old_string`/`new_string` are journaled verbatim in `toolInput`, now a pinned never-truncated contract (only tool *results* truncate); full file states live on disk and in checkpoints. `assistant.action` gains `toolUseId` (required, with `toolName`, when `action` is `"tool_use"`). `state.snapshot.recentFileAccess` slims to a `{path, timestamp}` pointer. Sentinels are unaffected: triggers on `path`/`filename`/`action` work unchanged, and `content` conditions and templates keep working — the sentinel view resolves the body at trigger time from a fingerprint-addressed retained-body map with a hash-verified disk fallback (`content` is now a registered virtual field for condition-path validation). The event payload contract is versioned file-level: `EVENT_SCHEMA_VERSION` (2) is exported from `@southbridgeai/hankweave/schemas` and recorded as `eventSchemaVersion` in `events.meta.json`; v2 is **not additive** — a consumer that read `file.updated.content` must move to the receipts-and-fingerprints model (`toolInput` + `sha256` + checkpoints). Measured motivation: file bodies were 77% of fleet journal bytes, 43.5% of them byte-identical repeats. Design: `intermediates/60-shim-debug-diet/proposal-fingerprint-events.md`
- **BREAKING (behavioral): tool-path `file.updated` matching now follows resolver semantics** — the per-tool-call check that decides whether a `Read`/`Write`/`Edit`/`MultiEdit` target counts as a watched file now goes through the shared `UnifiedFileResolver` (micromatch + cached gitignore rules) instead of raw minimatch with `matchBase`. Two consequences for hank authors: a slash-less pattern like `*.md` or `notes.md` now matches only at the project root on the tool path (write `**/*.md` / `**/notes.md` for recursive intent, matching what the codon-start snapshot and checkpoint system always did), and gitignored files plus hard-excluded paths (`read_only_data_source/`, checkpoint shadow repos) no longer emit `file.updated` on tool use. This makes the journal, sentinel routing, and `state.snapshot` consistent with the checkpoint system for the same `checkpointedFiles` list, as the config schema always promised. The direct `minimatch` dependency is removed (a Biome `noRestrictedImports` rule keeps it out). Spec: `intermediates/65-watched-patterns-bugs/02-divergent-pattern-matching.md`
- **Event journal writer holds its file open** — `FileEventStorage` opens `events.jsonl` once instead of reopening it for every event, and remembers the event count in an advisory `events.meta.json` sidecar instead of rescanning the whole journal at startup (measured in the investigation: writes 28K → 272K events/s; on-disk format unchanged). WebSocket handshakes now read the last events by seeking from the end of the file instead of parsing the entire journal (241 ms → sub-ms on a 200 MB journal).

### Fixed
- The two bundled models-data JSON imports in the LLM provider registry now carry `with { type: "json" }` import attributes. Deno refuses a bare JSON import, so any module graph that reached the registry failed to load there; Bun, Node 22, and `tsc` accept the attribute unchanged.
- **Crash-safe checkpoint storage** (#239) — a kill during the first checkpoint no longer leaves a half-built shadow repository that the next start accepts: the repository is built in a temporary folder and renamed only once its first entry exists; on start, a folder git cannot read is rebuilt and stale git lock files are removed; checkpoint storage is proven readable before the state file is loaded, so "could not read the repository" can never look like "no checkpoints"; a completed codon can no longer record an empty checkpoint id; and recovery rolls back only to save points git confirms exist - when none is restorable the working folder is saved to a `recovery/<timestamp>` branch, a "Recovery degraded" event is emitted and a fresh run starts. A rollback error no longer kills startup: a rollback rejected before touching files falls through to continuation, one that failed after changing files stops the boot and names the pre-rollback copy.
- **Loop iterations keep their `checkpointedFiles` across a restart** — checkpoint patterns are read from the execution plan rather than the top-level codon list, so a loop iteration registers its own patterns (and the same helper restores them after a rollback); previously a loop child's patterns were dropped after a restart and its files went uncheckpointed.
- **A rig setup runs again when a restart crossed a run boundary** — a rig is skipped only when its rig-setup checkpoint was taken in the run currently executing; a rig-setup checkpoint from an earlier run no longer lets a retry skip the rig after the working folder was restored to an older state.
- **Resume rollback no longer logs a bogus "Target checkpoint … not found in manifest" error or un-archives the wrong files** (#228). The archive manifest is not a checkpoint registry — only `archiveOnSuccess` archives ever land in it — so the old list-order lookup failed on every ordinary resume and, when the manifest was non-empty, fell back to restoring *every* archive, including ones made at or before the rollback target. Rollback now selects entries to restore by git reachability (`git rev-list target..pre-rollback-HEAD`): entries archived strictly after the target on the abandoned line (and `orphan` entries) are restored; entries at or before the target or on unrelated timelines stay archived; entries whose checkpoint SHA the repository does not know stay archived with a warning. Only successfully restored entries leave the manifest, and an archived copy never overwrites a path the target checkpoint tree already contains. Every rollback path (automatic resume, `rollback.toCheckpoint` through history, and the startup continuation seed) already verifies the target and snapshots the work tree before touching a file, so a failed rollback leaves the workspace intact.
- Resuming an execution with a changed hank.json in a non-interactive environment (CI, piped stdio, `--headless`) now fails closed with a self-contained error explaining the hash mismatch and the real recovery options (`-y`, `--start-new`, `--start-new --force`), instead of the misleading "Operation cancelled by user."; `--headless` is now always treated as non-interactive (it never prompts, even from a real terminal), and the `$schema` auto-add now happens before the execution hashes are recorded (with the hank hash additionally computed on `$schema`-normalized content), so rewriting a schema-less hank.json no longer makes the very next resume report a phantom config or data-source change.
- `--idle-timeout 0` is now accepted on the command line (0 disables the timeout, matching the documented default); values are parsed as strict integers, so inputs like `0.5` or `0junk` now error instead of being silently truncated (#232)
- `--help` now documents `--replay`, `--max-cost`, `--max-time`, `--without-proxy`, and `--ignore-data-mismatch` (marked deprecated); a parity test keeps the help text in sync with the parser's flag inventory (#230)
- Rerunning an already-completed execution (same data hash, no `--start-new`) now prints a clear notice — "Resumed completed execution <id> — nothing to do. All codons already completed. Use --start-new to run fresh." — on the console in headless mode and via the info event in TUI mode, instead of exiting silently like a successful fresh run. Exit code stays 0. (#231)
- **`Read` no longer fabricates `file.updated` events** — reading a watched file used to journal a `file.updated` with `action: "modified"` and the full file body embedded, although nothing touched the file. The audit log over-counted modifications, sentinels fired on phantom changes, and repeated reads of large reference files duplicated their bodies in the journal. Read is now excluded from watched-file tracking entirely (it also no longer updates the recent-file state or rebuilds the file tree). `file.updated` still fires at tool-use time for `Write`/`Edit`/`MultiEdit`; moving emission to confirmed tool results remains a separate change. Spec: `intermediates/65-watched-patterns-bugs/03-read-bug-explainer.md`
- **A corrupt journal line no longer breaks client connection** — the event journal reader skips unparseable lines (reporting a `corruptLines` count) instead of throwing mid-handshake, and a torn final line left by a crash is healed on the next startup so new events can't fuse with it. Previously one half-written line made every history-requesting WebSocket handshake fail with a SyntaxError.

## [0.10.0] - 2026-08-18

### Added
- **Startup catalog preflight for Pi-run models** — the startup self-test now verifies every Pi-routed model against Pi's own model catalog (a new `model_catalog` check), using the exact resolution rule codon launch applies (including `-high`/`-xhigh` effort-suffix fallback and models added via `~/.pi/agent/models.json`). A model the registry knows but Pi cannot serve (e.g. `glm-5.1`), a typo'd `pi/<provider>/<model>` spelling, or an OpenRouter id outside Pi's vendored list now fails at config load with the available catalog ids as suggestions, instead of failing mid-run at codon launch after earlier codons have already spent money.

### Changed
- **BREAKING: strict hank ref paths** — every path a hank author writes into a hank's config documents (`globalSystemPromptFile`, `promptFile`, `appendSystemPromptFile`, `rigSetup[].copy.from`, and string-valued `sentinels[].sentinelConfig` in `hank.json`; `systemPromptFile`, `userPromptFile`, and `structuredOutput.schemaFile` in sentinel config files) is now validated against three rules: it must be a portable relative POSIX path (no leading `/`, no backslash anywhere, no drive-letter prefix, no NUL bytes — the same string means the same file on every platform), it must stay inside the hank directory at every step of the spelling (`../prompts/x.md` from a subdirectory is fine; a ref that ever climbs above the hank root is rejected, even if it points back inside), and it must not pass through a symlink inside the hank (broken symlinks included; symlinks *above* the hank directory — e.g. macOS `/tmp` — are fine, the hank dir is realpath'd first). `rigSetup[].copy.from` trees additionally reject symlinks and special files (FIFOs, devices) anywhere inside them, including a special file named directly as the source. The rules are enforced identically at schema validation and at runtime load — backed internally by a new shared ref resolver (`server/hank-refs.ts`) and a branded `ValidatedRef` type, so no code path can read an authored ref without passing the gate. Hanks that referenced files via absolute paths or `../` escapes now fail at validation/load with the specific rule named; move those files inside the hank directory. Spec: `intermediates/63-strict-hank-paths/`
- **Late-bound harness selection** — `ModelInfo` now always carries the model's real identity (`providerId` = registry provider, `modelId` = canonical id); the retired `"pi"` pseudo-provider encoding is gone. Which harness runs a codon (Claude Agent SDK vs. embedded Pi) is computed at dispatch time by `selectHarness()`, and explicit `pi/<provider>/<model>` spellings set a new optional `harnessOverride: "pi"` field instead of rewriting the model's identity. Consequences:
  - Persisted execution plans no longer encode a routing decision. Plans saved with the old `providerId: "pi"` encoding are migrated on resume (split on the first slash back to the real provider). Because old plans don't record whether `pi` was user-forced, all legacy `pi` entries are treated as routing-derived — a legacy plan that explicitly forced an Anthropic model onto Pi will re-route to the Claude Agent SDK on resume.
  - Pi provider aliasing (`zhipuai`→`zai`) and OpenRouter re-routing (`moonshotai` → `openrouter/moonshotai/…`) are now applied at dispatch instead of frozen into the plan at validation, so resumed runs pick up current routing rules after an upgrade (routing bug-fixes apply retroactively mid-hank). This also means an explicit `pi/moonshotai/…` spelling now routes through OpenRouter like registry-resolved moonshotai models always did.
  - Cost tracking prices every model by the same `<provider>/<model>` key. Models that were previously priced by a pi-routing string that missed the registry (e.g. `zai/glm-*`, `openrouter/moonshotai/kimi-*`) now hit their real registry pricing entry, so incremental cost estimates appear for them.
  - Display names for Pi-run models show the real model name instead of `pi: <provider>/<model>`.
- Updated the pi packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`) to 0.84.2 — adds `gemini-3.7-flash` to pi's model catalog, which was already in the registry but failed the new pi-catalog preflight on 0.84.1
- Updated model data — refreshed `models-dev-data.json` from models.dev (185 → 188 providers, 6,120 → 6,472 models; new providers `scnet-token-plan`, `amd`, `runinfra`). No new OpenAI/Anthropic/Google models

### Fixed
- **Sentinel file refs resolved against the wrong config directory** — the runtime flattened the loader's per-config directories down to the first one, so every sentinel in a codon resolved `systemPromptFile`, `userPromptFile`, and `structuredOutput.schemaFile` against the *first* config's directory — silently reading the wrong file, or failing with ENOENT for configs at other depths. Each sentinel now resolves its refs against its own config file's directory
- **A FIFO (or other non-regular file) at a user-authored path no longer hangs the CLI** — `readFileSync` on a named pipe blocks forever, synchronously, so a FIFO at `promptFile`, `globalSystemPromptFile`, a sentinel config or its nested refs, the hank file itself (hashed before validation), or even `hankweave.json` (read for telemetry — this one froze `--help`) wedged the process with no error. Every runtime read of a user-authored path now checks the target is a regular file first (shared `checkRegularFile` in `server/fs-guards.ts`) and fails with "is not a regular file"; directories get the same clear message instead of a raw EISDIR
- **Rig `copy.from` can no longer name the hank directory itself** — copying the whole hank dir swept `hank.json`, prompts, and any pack/runtime artifacts into the rig (and cannot be represented faithfully in a packed bundle). Validation now rejects it — lexical spellings (`.`, `sub/..`) and symlinks back to it included — and suggests moving the files into a subdirectory and copying that
- **Published `hank.schema.json` was missing root fields** — the authoring schema it is generated from lacked `requirements`, `globalSystemPromptFile`, and `globalSystemPromptText`, and since the authoring root is `.strict()`, editors validating against the published schema flagged those legitimate fields as unknown keys. The root fields are now shared between the authoring and runtime schemas (with a parity test so they can't drift again), and CI regenerates the committed schemas on every PR and fails on any difference — previously only the release script regenerated them, and its preflight merely warned

## [0.9.0] - 2026-08-10

### Added
- **AWS Bedrock support** — target any Bedrock-hosted model as `amazon-bedrock/<inference-profile-id>` in hank.json or via model overrides (e.g. `amazon-bedrock/us.anthropic.claude-haiku-4-5-20251001-v1:0`, `amazon-bedrock/deepseek.v3.2`). Anthropic models on Bedrock run natively on the Claude Code harness, with `pi/amazon-bedrock/…` as the explicit Pi override; non-Anthropic Bedrock models run on Pi. Credentials come ambiently from the standard AWS environment — `AWS_BEARER_TOKEN_BEDROCK` (long-term Bedrock API key), or the SigV4 chain (`AWS_PROFILE`/SSO, key pair, ECS/EKS Pod Identity, IRSA; EC2 instance roles work for Anthropic models on the Claude Code harness only — Pi-routed Bedrock models need an explicit env credential) — plus `AWS_REGION` (defaults to `us-east-1` with a warning). Bedrock auth/access failures (`AccessDeniedException`, expired SSO sessions, invalid tokens, missing credentials, on-demand-vs-inference-profile mistakes, wrong region) now classify as permanent instead of being retried, each with a remediation hint.

- **Sentinels on AWS Bedrock** — sentinel `model` fields now accept Bedrock-hosted models (`amazon-bedrock/us.anthropic.claude-haiku-4-5-20251001-v1:0`), running through the AI SDK's `amazon-bedrock` provider. Sentinel auth is explicit-env only: `AWS_BEARER_TOKEN_BEDROCK` (also overridable as `HANKWEAVE_SENTINEL_AWS_BEARER_TOKEN_BEDROCK`) or `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` (+ `AWS_SESSION_TOKEN`), with `AWS_REGION` defaulting to `us-east-1`. Profile/SSO, container credentials, IRSA, and IMDS remain codon-only — supporting them for sentinels would bundle `@aws-sdk/credential-providers` (~6 MB transitive) for what two env vars cover. On chain-only machines Bedrock codons run normally while Bedrock-modeled sentinels are skipped at load with a message naming the accepted sources (see the README FAQ).

### Changed
- **The public `hankweave` npm package is now published with trusted publishing (OIDC) and carries provenance** — the public repo's release workflow authenticates to npm with a short-lived GitHub OIDC token minted by `id-token: write` instead of a long-lived `NPM_TOKEN`, and because both the repo and the package are public, npm generates a [provenance attestation](https://docs.npmjs.com/generating-provenance-statements) automatically: every published tarball is now cryptographically linked to the commit and workflow run that built it, verifiable with `npm audit signatures`. Trusted publishing needs npm ≥ 11.5.1, so the publish job moves from Node 20 to Node 24, and `permissions` moves from the workflow to each job so `create-release` keeps the `contents: write` it needs to attach binaries
- **The public package declares `repository` and `license`** — `hankweave` shipped with neither, so `npm view hankweave` reported `license: null` despite the Apache-2.0 `LICENSE.md` in every tarball. `repository.url` is now `git+https://github.com/SouthBridgeAI/hankweave-runtime.git`, which npm requires and verifies case-sensitively against the provenance attestation, and `license` is `Apache-2.0`
- Updated model data — refreshed `models-dev-data.json` from models.dev. No new OpenAI/Anthropic/Google models; drops the upstream-retired `anthropic/claude-opus-4-1` (and its dated snapshot), and `gpt-5.6-luna` is repriced from $1.00/$6.00 to $0.20/$1.20 per M tokens. Updated `llm-provider-registry` cost test expectations accordingly
- Updated `@anthropic-ai/claude-agent-sdk` to 0.3.224 and the pi packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`) to 0.84.1; `CLAUDE_SDK_VERSION` bumped in lockstep (the extraction cache key, enforced by unit test)

### Fixed
- **A failing `outputFiles` `beforeCopy`/`copy` command now fails the run** — previously the failure was only logged and emitted at OPERATION severity, the runtime continued to the "all codons completed" shutdown, and the headless process exited 0 despite the validator failure. The catch now transitions the run to failed and shuts down with exit code 1, failing fast instead of continuing to the next output group. Also fixed the exit-code computation reading run state after the terminal transition had already cleared it, which made any run marked failed/crashed before shutdown read back as success; proven by a live e2e (`tests/e2e/output-copy-exit-code-e2e.test.ts`)

## [0.8.0] - 2026-07-31

### Added
- **Parallel, manifest-driven test runner** — `tests/suite-manifest.ts` now declares every suite across six tiers (`unit` → `e2e-marathon`) and fails the run if any `*.test.ts` is unclaimed; 27 suites run, up from 4 (the rest were silently never referenced). `bun run test` runs suites concurrently by default (LPT-scheduled; free tier ~1m40s, was ~5m15s), with per-run reports in `.test-runs/<runId>/`: `report.html` (Southbridge design), `summary.md`, greppable `results.jsonl`/`tests.jsonl`, per-suite logs, and `triage.md`/`triage.json` on failure
- **Test-run budget enforcement** — `--max-cost`/`--max-time` decline suites whose declared estimates would breach the budget (before spending, not after) and exit non-zero when a limit fires; missing-credential skips stay green and are named. `--concurrency` now works with paid tiers. Contract tests pin the manifest invariants (default tier is structurally $0, env-key enforcement)
- **Adaptive live runner output** — rich terminals get an animated in-place status block (per-suite progress vs estimates, queue, run clock); GitHub Actions gets static lines plus `::error` annotations per failed suite in the PR checks UI; dumb terminals and redirects get plain escape-free lines
- **In-process Pi harness** (`server/pi-sdk-manager.ts`) — the Pi coding agent now runs in-process like the Claude SDK instead of as a subprocess shim; its events are translated to the claude-session schema (`server/pi-translation.ts`) and its crashes go through the same retriable/permanent failure policy
- **CI on every PR** — previously only develop-targeted PRs got CI. Now every PR gets lint+typecheck, the free tiers on 3 OSes, and a ~$0.45 paid smoke pair; the full paid sweep (~$1.70) runs when the PR is review-ready, on `[full ci]`, or via manual dispatch. Bun is version-pinned in CI
- **Per-codon `autoCompact` in hank.json** — opt a codon into harness auto-compaction with `"autoCompact": true`; default is off (see the breaking change below). Plumbed to both harnesses
- **Context-exceeded and compaction test coverage, all offline** — replay e2e for every `contextExceeded` detector shape, mock tests proving both harnesses surface provider input-overflow errors detectably, and discriminator tests pinning compaction-on vs compaction-off behavior
- **`HANKWEAVE_RUNTIME_EXECUTION_BASE_DIR` is now honored** — the knob existed but nothing consumed it; all execution-root paths resolve through it, which also fully sandboxes the last tests that touched the developer's real home directory

### Changed
- **BREAKING: context compaction is now OFF by default on both harnesses** — previously both silently auto-compacted at the window (pi even read the developer's `~/.pi/agent/settings.json`, so identical hanks behaved differently across machines). Compaction is now a per-codon opt-in (`autoCompact: true`); with it off, the context boundary surfaces as the provider overflow error — `terminateOn: contextExceeded` loops and `exhaustWithPrompt` codons still complete on it, but codons that previously crossed the window via silent compaction now fail unless they opt in. Spec and behavior matrix: `intermediates/55-compaction-default-off/spec.md`
- **`terminateOn: {type: "contextExceeded"}` works again** — the Claude SDK never surfaces the mid-session overflow error the runtime waited for (it emits a `compact_boundary` and keeps going), so these loops ran forever. `isContextExceeded` now detects overflow error results, auto compaction boundaries (both harnesses), and the legacy synthetic shapes; `exhaustWithPrompt` now stops at the first exhaustion signal, and `iterationLimit` loops absorb compaction and keep iterating
- **BREAKING: shim reorg — exactly two harnesses, both in-process** — removed the gemini-cli, codex, and opencode subprocess shims and all subprocess-shim machinery. Anthropic models run on the Claude Agent SDK; everything else on the embedded Pi agent. Google/OpenAI models route through pi (`gemini-2.5-flash` → `pi/google/gemini-2.5-flash`), `opencode/...` model strings are rewritten to `pi/...` so existing configs keep working, and reasoning-effort suffixes still resolve (passed as pi's `thinkingLevel`)
- **BREAKING: `GOOGLE_API_KEY` removed — set `GEMINI_API_KEY` instead** — one Google key name across every subsystem (sentinel override renames too: `HANKWEAVE_SENTINEL_GOOGLE_API_KEY` → `HANKWEAVE_SENTINEL_GEMINI_API_KEY`). Auth is now key-only: Gemini via `GEMINI_API_KEY` (gemini CLI OAuth gone), OpenAI via `OPENAI_API_KEY` (codex `~/.codex/auth.json` no longer read)
- **Pi sessions are hermetic** — `PiSdkManager` uses an in-memory settings manager, so a developer's personal `~/.pi/agent` compaction/retry/steering settings no longer leak into hank runs
- **TypeScript 7** — compiler upgraded 5.9.3 → 7.0.2 (the Go-native port); `bun run tc` drops ~13.9s → ~0.83s with identical type-checking results. `moduleResolution` is now `bundler` (TS7 removed `node10`), which let the hand-written `pi-ai-compat.d.ts` shim be deleted; `tsconfig.exports.json` pins `rootDir`; `typescript` moved from peer to dev dependencies; the strict-disabling `tests/tsconfig.json` was removed so editors see the same config CI enforces
- `hankweave init` now scaffolds four codons (haiku, gemini, pi, gpt) instead of five; the codex and opencode examples are gone. The gpt example runs on a **ChatGPT subscription** through pi's `openai-codex` provider (`pi login`, credential in `~/.pi/agent/auth.json`) instead of `OPENAI_API_KEY`; CI provisions it from the `CODEX_AUTH_JSON` secret via the new `scripts/codex-auth-to-pi-auth.ts`
- Removed the `@openai/codex-sdk` dependency; added `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai` (^0.80.10)
- **Marathon suite restructured from generation to ingestion** — `e2e-context-exhaustion` fills the context window by reading a pre-written corpus instead of generating essays, making it passable for the first time: 2/2 in 3m30s, $1.54. Its second test now proves an `iterationLimit` loop absorbs the compaction boundary under `autoCompact: true`

### Fixed
- **Network connection failures now classify as retriable** — "unable to connect", "fetch failed", and `ENOTFOUND`/`EAI_AGAIN`/`ECONNABORTED` previously fell to the unrecognized bucket at the pre-session gate, so a network blip at codon startup bypassed `onFailure: "retry"` and killed the run. The default test config's Gemini codon now carries a retry policy so transient blips self-heal
- **Rollback racing a codon completion crashed the runtime** — `handleCodonComplete` dereferenced `currentCodon` after several awaits; a rollback landing in that window caused an unhandled TypeError and a hung client. Also fixed a TUI crash on `state.snapshot` events with null `totalCost`
- **Every codon completes ~2s sooner** — the fixed "log parser catch-up" sleep in `handleCodonComplete` is replaced by an on-demand parser drain plus an explicit wait for pending state transitions (gap now 7ms median)
- Welcome wizard: Google key detection and credit validation now resolve the same key value, so a `GEMINI_API_KEY`-only setup no longer passes detection and then fails validation
- **Test-suite reliability overhaul** — a deep flake audit (28 static findings + artifact mining) fixed assertions that could never fail, port TOCTOU races, colliding execution directories, lossy event-stream counts, and tests touching real home-directory state; ~36s of blind sleeps became condition waits; two test files that had never run anywhere now run; mis-tiered live tests moved out of the free tier; new replay pacing knobs (`HANKWEAVE_REPLAY_MAX_DELAY_MS`, `HANKWEAVE_REPLAY_SPEED_MS`) cut minutes from offline suites. Proven with three consecutive full sweeps at `--concurrency 4`: 26/26 suites × 3, zero failures across 2,400 tests

## [0.7.5] - 2026-07-20

### Added
- `gpt-5.6` now resolves to `gpt-5.6-sol` via a registry model shortcut, in every spelling: bare (`gpt-5.6`), provider-qualified (`openai/gpt-5.6`), effort-suffixed (`gpt-5.6-high`, `gpt-5.6-xhigh`), and combined (`openai/gpt-5.6-xhigh`). OpenAI ships `gpt-5.6` as sibling variants (`-sol`/`-luna`/`-terra`) and codex has no abstract `gpt-5.6` slug, so any spelling that would strip down to bare `gpt-5.6` at the shim would fail at runtime despite resolving successfully in the registry (the auto-generated effort variants of the abstract record made this reachable). Explicit variant ids (`gpt-5.6-luna`, `gpt-5.6-sol-xhigh`, …) are unaffected. Codex 0.144.6 supports `high`/`xhigh` for all three variants; the shim's no-suffix default remains `high` (codex's own defaults are lower: sol `low`, luna/terra `medium`)
- Kimi K3 (`kimi-k3`, `moonshotai/kimi-k3`) is automatically routed through the pi shim's OpenRouter provider (`pi/openrouter/moonshotai/kimi-k3`, authenticated via `OPENROUTER_API_KEY`). Bare and Moonshot-org-qualified spellings (`moonshot/…`, `moonshot-ai/…`) are normalized to the OpenRouter-canonical `moonshotai/kimi-k3`; strings already carrying a shim prefix are left untouched

### Changed
- Updated model data — refreshed `models-dev-data.json` from models.dev (167 providers, 5,517 models). Adds `openai/gpt-5.6`, `openai/gpt-5.6-luna`, `openai/gpt-5.6-sol`, `openai/gpt-5.6-terra`, `openai/gpt-realtime-2.1`, and `google/gemini-omni-flash-preview`. Drops 12 upstream-removed Anthropic snapshots (`claude-3-5-sonnet-20241022`, `claude-3-opus-20240229`, `claude-opus-4-0`, `claude-sonnet-4-20250514`, …). Updated `llm-provider-registry` unit test expectations accordingly (assertions repointed to `claude-sonnet-4-5-20250929`, which has identical pricing)
- Updated `@openai/codex-sdk` to 0.144.5 (root and codex shim) and rebuilt the codex shim — required for the `gpt-5.6-*` models, which OpenAI rejects on codex < 0.144 ("requires a newer version of Codex")
- Updated `@earendil-works/pi-coding-agent` to 0.80.10 and rebuilt the pi shim. 0.80.8 replaced the SDK's synchronous `AuthStorage`/`ModelRegistry` pair with the async `ModelRuntime` facade (`AuthStorage` is no longer exported), so the shim's session setup and env-key injection were migrated to `ModelRuntime.create()` + `setRuntimeApiKey()`
- Updated `@anthropic-ai/claude-agent-sdk` to 0.3.212, then 0.3.215
- Updated `@openai/codex-sdk` to 0.144.6 (root); `CODEX_SDK_VERSION` bumped to match, now enforced by a unit test that compares it against the package.json pin so future SDK bumps can't leave it stale

### Fixed
- `CODEX_SDK_VERSION` in `server/codex-runtime-extractor.ts` was stale at `0.144.1`: compiled binaries extract the embedded codex binary to `~/.hankweave/codex-sdk/<version>/` and skip extraction when that directory's completion marker already exists, so users upgrading a standalone binary silently kept the old codex. Now stamped `0.144.5` to match the shipped SDK
- `CLAUDE_SDK_VERSION` in `server/claude-runtime-extractor.ts` was stale at `0.3.156` — the same upgrade bug as the codex constant below: users upgrading an already-used standalone binary silently kept the previously extracted Claude native runtime, pairing the new JS SDK with a stale executable. Now stamped `0.3.215` and enforced by a unit test against the package.json pin (same guard as codex)
- Compiled binaries now embed and extract `codex-code-mode-host` beside the codex binary. Codex ≥ 0.144 spawns this companion V8 runtime as a sibling of its own binary for models whose metadata declares `tool_mode: "code_mode_only"` (the `gpt-5.6-*` variants), so tool calls on those models failed with "failed to spawn code-mode host … No such file or directory" in standalone-binary mode. `needsCodexExtraction()` also checks for the host, so host-less caches from older Hankweave builds re-extract

## [0.7.4] - 2026-07-03

### Added
- GLM models (`glm-5.2`, `zai/glm-5.2`, …) are automatically routed through the pi shim's native Z.AI provider (`pi/zai/<id>`, authenticated via `ZAI_API_KEY`). The pi shim now recognizes the `zai` credential

### Changed
- Zhipu AI (`zhipuai`) is now the preferred/canonical provider for GLM models in the registry (`zai`/`Z.AI` is its international brand), so a bare `glm-*` id resolves deterministically to `zhipuai/...` instead of to whichever reseller happens to load last in the models.dev data. Runtime execution still routes through the pi shim's `zai` provider, since the pi SDK has no `zhipuai` provider
- Updated model data — refreshed `models-dev-data.json` from models.dev (147 providers, 5,109 models). Adds `anthropic/claude-sonnet-5` (Claude Sonnet 5, released 2026-06-30), now the most-recent Anthropic Sonnet, so the `sonnet` shortcut and fuzzy matches resolve to it instead of `claude-sonnet-4-6`. Also drops the upstream-removed `claude-3-5-haiku-20241022`/`claude-3-5-haiku-latest` aliases. Updated `llm-provider-registry` unit test expectations accordingly
- Updated `@openai/codex-sdk` to 0.142.4 (root and codex shim) and rebuilt the codex shim
- Updated `@earendil-works/pi-coding-agent` to 0.80.3

### Fixed
- 

## [0.7.3] - 2026-06-23

### Added

- DeepSeek provider support: `deepseek` is now a first-party provider. DeepSeek exposes an OpenAI-compatible API, so the registry reuses the OpenAI factory pointed at `https://api.deepseek.com` (override with `DEEPSEEK_BASE_URL`), authenticated via `DEEPSEEK_API_KEY`. `languageModel()` is routed to `/chat/completions` (DeepSeek doesn't implement the newer Responses API), so health checks and direct `generateText` calls work. Any `deepseek`-named model resolves to this provider rather than a reseller. The previous custom deepseek shim was removed in favor of routing through pi
- `--validate` now warns when a loop-body codon aborts on failure (the default `onFailure: "abort"`): a single transient blip on any iteration (idle-timeout abort, one-off provider error) halts the entire loop run, so the warning suggests `onFailure: "retry"` (with `retryConfig`) or `"ignore"` instead
- Shared API error classifier (`server/error-classification.ts`): single source of truth for whether an API failure is retriable, used by both the runtime's result-message handling and CodonRunner's extension logic
- Default stream-inactivity timeout (180s) for Claude SDK sessions; previously the SDK path had no inactivity bound when `shimIdleTimeout` was unset, so a hung streaming connection waited until the OS killed the socket
- `--no-wipe` flag: with `--start-new --force`, preserves the existing `agentRoot/` workspace instead of wiping it, so files injected directly into `agentRoot/` (without going through `data/`) survive a forced fresh start.

### Changed
- Transient API errors (socket drops, connection resets, 5xx/overloaded, timeouts, rate limits) are now classified retriable, so `onFailure: "retry"` fires on them; unrecognized API error text defaults to retriable (bounded by `retryConfig.maxAttempts`). Auth, invalid-request, billing/credit/quota, and provider usage-limit caps (`GoUsageLimitError`/`FreeUsageLimitError`, "usage limit", "available balance", "out of budget") remain non-retriable so retries don't burn attempts on a depleted plan/balance
- Explicit rate-limit signals (`429` / `rate_limit`) now take precedence over the broad billing/quota match, so a transient per-minute rate limit whose body also mentions "quota" stays retriable instead of being marked permanent
- Transient-crash retry is now generalized across all runtimes: a process that exits/crashes without a usable result message (Claude SDK mid-stream crash, or an early/pre-init gemini/pi/opencode shim exit) is given a bounded-retriable backstop reason instead of defaulting to non-retriable, so `onFailure: "retry"` is honored uniformly (cc-500 failure class)
- Permanent SDK API failures (billing/auth/400) now route through the codon failure policy via the normal exit path rather than an immediate fatal shutdown — so failed-state is recorded and a codon configured `onFailure: "ignore"` continues instead of being force-aborted
- Idle-timeout aborts now write a synthetic error result to the session log, surfacing as a retriable timeout failure (previously: failed with no failure reason, resolved as non-retriable)
- In headless mode, a retriable failure under `onFailure: "abort"` now fails and shuts down instead of parking in "stay-active" (no interactive client will ever issue a manual retry, so the run would otherwise hang forever). A new `SHUTDOWN_WATCHDOG_MS` (30s) backstop force-exits the process if any awaited shutdown step (process kill, sentinel/telemetry flush, pending state transitions, event-journal drain) wedges, so a detected-fatal run can never hang indefinitely

### Fixed

- Disguised SDK errors (result `subtype="success"` with `is_error=true`, e.g. transport failures) aborted runs configured with `onFailure: "retry"` without any retry attempt
- Disguised SDK errors no longer set `successResultReceived`, so the SDK's subsequent thrown error is reported as a real failure instead of being suppressed as a "post-success SDK error"
- The SDK emitting a retriable error result and *then* throwing is now decided by retriability of the classified reason, not by whether a result arrived, so it routes to the retry path instead of a fatal abort
- Local shim/replay process failures (missing `node`/`bun`, bad cwd, unexecutable shim) now stay fatal instead of being misclassified as retriable API crashes — only the Claude SDK manager's `error` event carries API/transport crashes
- `codon.completed` reported `exitStatus: {type: "success"}` for failed codons whose process exited 0 (disguised errors); `exitStatus` is now derived from the codon's final status
- `--start-new --force` now wipes the existing `agentRoot/` workspace when reusing an execution directory, so stale outputs from a prior run no longer leak into the fresh start. The prior `.hankweave/` is still preserved as a `.hankweave.backup-*`.
- Run wedged after a codon retry succeeded: `StateManager.getCodonRecord` returned the *first* record for a codon ID, which was the failed attempt's terminal record after a retry appended a new one. Callers like `handleCodonComplete` saw `status: "failed"` and early-returned, so the running record never advanced to completed. It now returns the *latest* record, mirroring the `CodonTransitioned` reducer
- Cost tracking could not compute cost for prefixed model IDs: `CostTracker` now takes a `ModelInfo` and builds a `providerId/modelId` pricing key (bare model ID for passthrough shim providers like pi/opencode), so registry pricing lookups resolve instead of silently yielding $0


## [0.7.2] - 2026-06-10

### Added
- 

### Changed
- Updated `@anthropic-ai/claude-agent-sdk` to 0.3.170
- Updated `@openai/codex-sdk` to 0.139.0 (root and codex shim)
- Updated `@earendil-works/pi-coding-agent` to 0.79.1 and rebuilt the pi shim (model catalog now includes `anthropic/claude-fable-5`)

### Fixed
- `bun run test` readiness check rejected the project root after the package was renamed to `@southbridgeai/hankweave`

## [0.7.1] - 2026-06-03

### Added
- 

### Changed
- 

### Fixed
- 

## [0.7.0] - 2026-06-01

### Added

- **Trace upload on run completion** — When `HANKWEAVE_TRACE_BRAINTRUST` and/or `HANKWEAVE_TRACE_LANGFUSE` are set, the runtime registers a post-run trace upload via the `hankweave-trace` CLI (`npx`/`bunx hankweave-trace`, overridable with `HANKWEAVE_TRACE_BINARY`). A `hankweave-trace config` check runs at startup so misconfiguration is surfaced immediately, and the upload runs synchronously in `shutdown()`/force-shutdown (with a guard against double-upload) rather than in an exit handler. New `server/trace-watcher.ts`.
- **Pi shim Node.js runtime preflight** — The pi shim is always spawned under Node (it bundles `@earendil-works/pi-coding-agent` → undici, which crashes under Bun). Before launch, `assertPiNodeRuntime()` verifies the PATH `node` exists and is ≥ `22.19.0` (`MIN_PI_NODE`), throwing an actionable `PiRuntimeError` (carrying the resolved node path/version) instead of letting pi die downstream with an opaque module-load crash. Pi-shim detection keys off the parent dir being `pi`, which holds across source, dist, and extracted-binary layouts.
- **Self-test failure classification** — Shim self-test failures are now classified (`launch`, `binary-missing`, `auth`, `check`, `unknown`) and the aggregate error appends guidance tailored to the categories that actually occurred, so a launch/runtime crash is never misreported as an API-key problem. Failed self-tests render per-model bullets that include each failed check's specific message (e.g. where a binary was searched).
- **Secret masking in validation output** — Environment variables shown in `--validate` output are masked when their name looks secret (`SECRET`/`TOKEN`/`KEY`/`PASSWORD`/etc., with `PUBLIC`/`PUBLISHABLE` exempted), revealing only the last 4 characters of long values. Readable config (URLs, hosts, public keys) is shown verbatim. New `isSensitiveEnvKey()`, `maskSecretValue()`, `formatEnvVarForDisplay()` utilities.
- **`update-models-dev` command and daily workflow** — New `.claude/commands/update-models-dev.md` slash command that fetches fresh `models.dev` data, runs unit tests, and reports newly added models, plus a GitHub Actions workflow that runs it on a schedule and opens a PR. Includes `scripts/e2e/test-new-models.ts` for parallel smoke-testing new models.

### Changed

- **Upgraded `@anthropic-ai/claude-agent-sdk` to 0.3.156** (from `^0.1.70`) — Reworked the binary build and shim runtime to match the new SDK layout.
- **Upgraded `@openai/codex-sdk` to 0.135.0** (from 0.104.0) — Codex shim bumped to `0.135.0`. The vendor binary layout changed (`<triple>/bin/<binary>` in v0.135.0+, falling back to the legacy `<triple>/codex/<binary>`); `codex-runtime-extractor.ts` now resolves both layouts via `resolveCodexBinaryInTripleDir()`.
- **Migrated the pi shim to `@earendil-works/pi-coding-agent` 0.77.0** (from `@mariozechner/pi-coding-agent` 0.57.1).
- **Node engine requirement raised to `>=22.19.0`** (from `>=20.0.0`) — Applies to the root package and the pi shim, matching the pi/undici requirement.
- **Updated model data** — Refreshed `models-dev-data.json` and the backup with the latest provider model entries. Codex tests and the `--init` codex scaffold now use `gpt-5.2` (works with both subscription and API key) instead of the API-only `gpt-5.1-codex-mini`.
- **More actionable "binary not found" errors for shims** — OpenCode now reports exactly where it searched (PATH names vs filesystem paths), and the Gemini self-test names the binary and lookup mechanism. Shim self-test JSON-parse failures surface the exit code and captured stderr instead of swallowing the real cause.

### Fixed

- **Event journal not fully drained before shutdown returns** — `shutdown()` now awaits the file-backed event journal append queue before returning, so tests (and callers) that replace or delete the execution directory immediately afterward don't race with in-flight journal writes.

## [0.6.2] - 2026-03-19

### Added

- **Exported public types and schemas** — `server/exports/types.ts` and `server/exports/schemas.ts` expose a stable set of runtime types and Zod schemas for use by external consumers. A dedicated `tsconfig.exports.json` and updated build script generate the exports bundle.

### Changed

- **Updated model data** — Refreshed `models-dev-data.json` with latest provider model entries (March 2026). (ENG-225)
- **Codex shim API key logic consolidated** — `resolvedApiKey`, `apiKeySource`, and `isAuthConfigured` are now readonly getters on `CodexShim`, replacing scattered utility functions. Key priority order is explicit and tested: `OPENAI_API_KEY` > `CODEX_API_KEY` > `~/.codex/auth.json`. Unit and integration tests cover all priority combinations.

### Fixed

- **Codex shim falls back to SDK bundled binary when `codex` not on PATH** — `resolveCodexPath()` previously called `writeStartupError` if `which codex` failed, blocking the SDK's own `findCodexPath()` from running. In CI, codex is not on PATH but is available via npm platform packages. Now passes `null` to the Codex constructor so it can resolve the binary itself; self-test also tries `tryFindSdkBundledCodex()` as a fallback.
- **Codex shim `WebSearch` defers `tool_use` emission until `item.completed`** — WebSearch items arrive with `query: ""` at `item.started`; the real query only appears in later streaming chunks. Deferring emission ensures transcript logs record a non-empty query.
- **Codex warnings no longer thrown as errors** — The shim previously threw on any non-fatal warning message from Codex, causing spurious failures. Warnings are now logged and ignored.
- **Codon failure classification reads `msg.result` instead of `msg.error`** — `ResultMessage` has no `error` field; error text lives in `msg.result`. Reading `msg.error` always yielded `undefined`, so every error result was classified as `{ type: "unknown", retriable: false }`, including retriable timeouts and rate-limit errors.
- **Loop codons funded via hank proportional shares now route correctly** — When a hank used proportional allocation with a named share for a loop but the loop had no explicit `budget` field, `loopContext.loopBudget` was `undefined`. The routing condition fell through to `resolveHankScopedLimits`, which looked up shares by codon ID instead of loop ID, yielding a $0 allocation. Now synthesizes an implicit `loopBudget: {}` so the correct loop-scoped path is taken.

## [0.6.1] - 2026-03-12

### Added

- **Execution budget system** — Per-codon and per-hank cost, time, and token limits with automatic enforcement. Four budget currencies: `maxDollars` (cost cap), `maxTimeSeconds` (wall-clock cap), `maxOutputTokens` (cumulative output token cap), and `maxContextTokens` (context window high-water mark cap). Budgets are declared in `hank.json` under a `budget` object at the hank level, loop level, or codon level.
- **Budget allocation modes** — Three strategies for distributing a global budget among codons: `shared` (default, first-past-the-post — each codon draws from the full remaining pool), `proportional` (share-based with explicit percentages via a `shares` map; unspent budget flows back to the pool), and `proportional-strict` (share-based but unspent budget evaporates). Allocation mode is set on the parent container's `budget.allocation` field.
- **`--max-cost` and `--max-time` CLI flags** — Runtime-level budget overrides. `--max-cost 5.00` caps the entire run at $5; `--max-time 3600` caps it at 1 hour. CLI values act as a ceiling — they cap but never raise hank-declared limits.
- **`onExceeded` budget policy** — Configurable behavior when a limit is hit: `"complete"` (default) marks the codon as completed and moves on, `"fail"` marks it as failed and triggers the codon's failure policy. Set per-codon or as a container default.
- **Loop-level budgets** — Loops can declare their own `budget` with `maxDollars`, `maxTimeSeconds`, allocation mode, and shares. Codon caps within loops are per-iteration (not cumulative across iterations).
- **Active watchdog timer for time budgets** — A 1-second interval timer checks wall-clock elapsed time independently of cost events, ensuring `maxTimeSeconds` is enforced even when the model is silently thinking with no token events.
- **Budget preflight validation table** — `--validate` now displays a table showing the resolved budget for each codon: ceiling source, allocation mode, per-codon limits, and any warnings (e.g., shares that don't sum to 1.0, unknown codon IDs in shares maps).
- **End-of-run budget summary table** (`budget.summary` event) — When a run completes, a summary table is emitted showing per-codon budget vs. actual usage (dollars, time, output tokens), codon status, and whether any limits were exceeded. The TUI renders this inline before the shutdown summary.
- **Budget hydration on resume** — When resuming a run, the budget system hydrates prior spending and elapsed time from completed runs so allocation calculations account for money and time already spent.
- **Pi agent harness shim** (`shims/pi/`) — New shim enabling hanks to run on the Pi agent. Includes session management, provider auth, a translator for the Hankweave message protocol, idle watchdog, and debug recording.
- **OpenCode agent harness shim** (`shims/opencode/`) — New shim enabling hanks to run on the OpenCode agent. Includes agent orchestration, model resolution, prompt building, tool handling, and self-test.
- **Shared shim common package** (`@shims/common`) — Extracted arg parsing, message protocol types, session management, idle timeout logic, and tool definitions into a shared package used by all shims.
- **OpenCode codon in `--init` template** — `hankweave --init` now scaffolds an OpenCode codon alongside the existing Haiku, Gemini, Codex, and Pi codons.
- **Package sanity check in release script** — The release dry-run now runs `npm pack --dry-run` and validates file count (<500), unpacked size (<30MB), and checks for `node_modules` leaking into the tarball. Catches packaging errors before they reach npm.

### Changed

- **Codex shim rewritten** — The codex shim has been substantially rewritten to use the shared `@shims/common` package, with full source and build infrastructure (`rebuild.sh`, TypeScript sources, docs). Includes improved Windows support with vendored `codex.exe` discovery from npm global installs.
- **Passthrough provider model validation uses real capabilities** — When a model is routed through a passthrough shim (e.g., `opencode/anthropic/claude-haiku-4-5`), the model validator now resolves the underlying model from the registry to get real capabilities (context limits, cost data, modalities) instead of using generic defaults.
- **Budget fields nested in `budget` object** — Codon-level budget fields (`maxDollars`, `maxTimeSeconds`, `maxOutputTokens`, `maxContextTokens`, `onExceeded`) are now nested inside a `budget: {}` object in `hank.json`, rather than being top-level codon fields. Hank-level and loop-level budget config follows the same pattern.
- **`maxDurationSeconds` renamed to `maxTimeSeconds`** — For consistency across the budget spec. Applies to both hank-level and codon-level config.
- **`maxCost` renamed to `maxDollars`** — Clearer naming that distinguishes dollar cost from other budget currencies.
- **Codon budget caps are per-iteration in loops** — A codon's `maxDollars` inside a loop applies fresh to each iteration, not cumulatively across the entire loop.
- **Shared allocation uses first-past-the-post** — In `shared` mode, each codon gets access to the entire remaining pool (not a uniform split). When the pool is exhausted, whoever is running gets stopped.

### Fixed

- **npm publish failed due to shim `node_modules` in tarball** — The Pi and Codex shims' `node_modules/`, `src/`, `tests/`, and build files were being included in the published npm package (36,575 files, 542MB). Added `.npmignore` exclusions for `shims/*/node_modules/`, `shims/*/src/`, `shims/*/tests/`, and other build-time-only files. Only the bundled `index.js` per shim is shipped.
- **Loop budgets in proportional allocations** — Proportional share resolution now correctly accounts for loop-scoped budgets when computing per-codon allocations.
- **Loop time aggregates** — Fixed time tracking aggregation for loops where elapsed time was not correctly summed across iterations.
- **Codon `maxDollars` zeroed when no explicit share and shares sum to 1.0** — When all shares were explicitly assigned (summing to 1.0) and a codon had no share entry, its computed allocation was $0. Now correctly falls through to the unallocated pool calculation.
- **Codon `maxDollars` caps (not overrides) proportional share allocation** — A codon's explicit `maxDollars` now acts as a ceiling on its proportional share, rather than replacing it entirely.
- **Loop-scoped resolution dropping hank dollar limits when loop has no `maxDollars`** — When a loop had no `maxDollars` of its own, the hank-level dollar limit was not propagated to codons inside the loop. Fixed to carry the hank ceiling through.
- **Budget validation table and preflight warnings** — Fixed alignment and content issues in the `--validate` budget table display.
- **TUI label for context token breaches** — The TUI now correctly labels context token budget breaches (was showing wrong currency name).
- **`maxContextTokens` shown in budget table** — The preflight and summary tables now include the context token limit column.
- **Pi shim conflict detection before session prep** — Explicit wait conflict detection (idle timeout vs requested silence) now runs before Pi SDK session initialization, avoiding unnecessary SDK startup on known configuration errors.
- **Pi shim path resolution** — Fixed shim entry point path to use `./index.js` instead of `dist/index.js`.

## [0.5.7] - 2026-03-07

### Added

- **Rig output streaming (`rig.output` event)** — Rig setup commands now emit real-time `rig.output` events with stdout/stderr lines, throttled to 1 event per second per stream. The TUI displays rig output inline and uses the last output line as a hint in the activity heartbeat spinner. Enables clients to show rig setup progress instead of a silent wait.
- **Context-aware TUI activity spinner** — The "Working..." heartbeat now shows phase-specific labels: "Rig running" during rig setup, "Model thinking" during agent execution, and "Completing sentinels" during sentinel drain. The last rig output line is shown as a hint alongside the spinner.

### Changed

- **TUI cost display is now opt-in** — Cost data (dollar amounts, token totals) is hidden in the TUI by default. Set `HANKWEAVE_RUNTIME_SHOW_COSTS=1` to display costs.
- **Updated model data** — Refreshed `models-dev-data.json` with latest provider model entries (March 2026).

### Fixed

- **Resume without `--data` used CWD instead of original data path** (ENG-196) — When resuming via `--execution` without an explicit `--data` flag, the data source path is now read from `execution-meta.json` instead of defaulting to the current working directory. Prevents hash mismatches when resuming from a different directory.
- **Server hung on resume when killed execution had no checkpoints** (ENG-196) — A guard condition prevented starting a fresh run when a failed execution thread had no checkpoints to roll back to. The server now starts fresh instead of hanging indefinitely.
- **Replay flow-control decisions lived in wrong module** (ENG-196) — Moved replay-specific startup logic from `replay.ts` into `HankweaveRuntime`, where other flow-control decisions live.
- **Rig output flush interval leaked on command error** — The 1-second flush interval for rig output throttling was not cleared when the spawned command errored, causing a timer leak.

## [0.5.6] - 2026-03-02

### Added

- **Replay mode (`--replay` flag)** — Deterministic re-execution of a previous run from its JSONL logs, without making real LLM API calls. Pass `--replay <execution-dir>` to replay any completed execution. The original execution directory is copied to a temp location (preserving the source as read-only), hank config and data paths are auto-discovered from `execution-meta.json`, and rig setup and sentinels are skipped since the copied directory already has post-setup state. Replay uses timestamp-based inter-message pacing (capped at 5s) for realistic output timing. Useful for debugging, demos, and testing TUI/client integrations without API spend.
- **Timestamps in LLM log entries** — Every JSONL message written by `ClaudeAgentSDKManager` and `ShimProcessManager` now includes an ISO 8601 `timestamp` field. Enables the replay mode's realistic timing and improves log forensics.
- **`BaseProcessManager` base class** — Extracted shared context-exceeded detection logic (`detectContextExceeded()`, `emitExit()`) into a common base class. `ClaudeAgentSDKManager`, `ShimProcessManager`, and the new `ReplayProcessManager` all extend it. No behavior change; internal cleanup.

### Changed

- **Context overflow detection unified** — `ClaudeAgentSDKManager` previously had its own inline context-exceeded check that only matched a subset of failure patterns. All process managers now use the shared `isContextExceeded()` function via `BaseProcessManager`, fixing cases where context overflow was not correctly reported by the SDK manager.
- **`ShimProcessManager` stdout processing** — Replaced raw `stdout.pipe()` to the log stream with a `readline.Interface` for line-by-line processing (needed for timestamp injection). The `stdout` event is now emitted per-line from the readline handler.

### Fixed

- **TUI shutdown summary showed wrong output path** (ENG-211) — The "Run Complete" summary box displayed `{executionPath}/outputs/` as the fallback output location when no explicit `outputDirectory` was configured. Outputs actually live in `agentRoot/`. Fixed to show the correct agent workspace path.
- **Could not resume auto-managed executions via `--execution`** (ENG-198) — Using `--execution` with a path inside `~/.hankweave-executions/` always threw a hard error, even for existing executions the user wanted to resume. Now checks for the presence of `execution-meta.json` — if the metadata file exists (indicating an existing execution), resume is allowed. Only creation of new executions in the managed directory is blocked.

## [0.5.5] - 2026-02-26

### Added

- **`--overwrite-output` CLI flag** — When set, existing files in the output directory are overwritten in-place instead of being renamed with `_N_timestamp` suffixes. Useful for workflows that always produce the same output filenames across codons and want the latest version, not a history. Default behavior (rename on conflict) is unchanged.
- **`HANKWEAVE_*=unset` env var passthrough** — The `HANKWEAVE_*` environment variable passthrough mechanism now supports the special value `"unset"`. When `HANKWEAVE_FOO=unset` is set, `FOO` is actively removed from both the server's own process environment (before sentinel provider initialization) and child process environments (codon agents). Solves the proxy inheritance problem where `ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL` from a parent process (e.g., hankhelp) would propagate into codon agents and sentinels, causing guide injection, cost inflation, and silent sentinel failures.

### Changed

- **Cost tracking extracted from runtime** — Cost computation and lifecycle management moved from `HankweaveRuntime` into a dedicated `CostTracker` class owned by `CodonRunner`. No behavior change; internal cleanup.

### Fixed

- **Sentinel `output.file` and `output.lastValueFile` now work** — Both fields in sentinel JSON configs were silently ignored despite passing Zod validation. Sentinel output always went to auto-generated paths in `.hankweave/sentinels/outputs/` regardless of what was configured. The sentinel constructor now reads `config.output.file` and `config.output.lastValueFile` as fallbacks when `settings.outputPaths` (hank.json) is not set. Priority chain: `settings.outputPaths` (codon-level) > `config.output.*` (sentinel-level) > auto-generated. Path resolution uses the same convention: paths with `/` resolve to `agentRoot`, bare filenames stay in the managed directory.
- **Sentinel `output.format` now works** — The `output.format` field (`"text"` | `"jsonl"`) was also silently ignored. It now controls two things: (1) the auto-generated file extension when no explicit path is set (`.md` or `.jsonl`), and (2) the write format for text outputs — `"jsonl"` wraps each text output as a JSON line with `text`, `timestamp`, and `sentinelId` fields, useful for downstream parsing. The `"json"` option was removed to avoid confusion (it produced JSONL, not valid JSON). A new validation refinement rejects configs that set both `structuredOutput` and `output.format`, since structured output determines its own format.
- **Structured output E2E tests selecting deprecated model** — Two E2E tests (`Schema file loading`, `Cost tracking`) were failing because dynamic model selection grabbed `anthropic/claude-3-5-haiku-latest` (deprecated by Anthropic) before `anthropic/claude-haiku-4-5`. Fixed to prefer the current model name.

## [0.5.4] - 2026-02-20

### Added

-

### Changed

-

### Fixed

- **Release CI: all 5 platform builds now succeed** — `darwin-x64` and `linux-arm64` builds were failing because `bun install` only fetches the codex binary for the host architecture. Cross-compilation targets now fetch the correct binary via `npm pack` before building. Also survived the retirement of `macos-13` (Intel) runners along the way.

## [0.5.3] - 2026-02-20

_Patch releases 0.5.1–0.5.3 were a hat-trick of CI fixes, each one revealing the next. All three are consolidated here._

### Changed

- **Dynamic model selection for credit validation** — `validateApiCredits()` now uses the model registry to find the cheapest recent model per provider instead of hardcoding model names that rot when providers deprecate old models. `findCheapestModel()` prefers models updated in the last 6 months, falls back to 1 year, then all candidates.

### Fixed

- **Remote hanks with slashed branch names** — URLs like `.../tree/release/alpha/path/to/hank` now work correctly. The URL parser couldn't tell where the branch name ended and the file path began for branches containing `/`. Now uses `git ls-remote` to resolve the actual ref before cloning.
- **Release script: modify/delete conflicts on stripped files** — The merge from `develop → release/alpha` now auto-resolves modify/delete conflicts when the conflicting files are in the internal strip list. The dry-run feasibility check also catches `DU`/`UD` conflict markers it previously missed.
- **Release CI: cross-platform codex binary builds** — `darwin-x64` and `linux-arm64` executable builds fixed via cross-compilation using `npm pack`. Also switched `darwin-x64` off the retired `macos-13` runner.

## [0.5.0] - 2026-02-17

### Added

- **Shim idle timeout** — Configurable timeout that aborts agent harnesses when no events are received within a deadline. Prevents runs from hanging indefinitely on stalled agents. Configurable per-codon (`shimIdleTimeout`), per-hank (in `overrides`), or runtime-wide (`--shim-idle-timeout` CLI flag / `hankweave.json`). Shims default to 120s.
- **Environment metadata in `execution-meta.json`** — Execution metadata now records hankweave version, invocation method (binary/bun/node/deno), platform, arch, OS release, and runtime version. Schema version bumped to 1.1.0.
- **Wizard credit validation** — The welcome wizard now makes a lightweight API call to verify credentials have working credits before launching the demo, catching dead keys and exhausted balances up front.
- **Wizard model fallback** — The demo wizard now adapts to whatever provider the user has available (Anthropic → OpenAI → Google) instead of failing when the user lacks Anthropic credentials.
- **Wizard completed-run detection** — If the user already ran the demo with the same data folder, the wizard detects the prior completed run and offers to start fresh.

### Changed

- **Idle timeout validation** — `--idle-timeout` and `--shim-idle-timeout` CLI values are now validated (must be positive finite integers within bounds). Previously, invalid values like NaN could cause instant aborts.
- **Error tracking enrichment** — Original `Error` objects are now preserved at all failure sites instead of creating synthetic errors at the capture point. Correlation context (`runIdHash`, `codonIdHash`, `codonPosition`, `model`, `hankweaveVersion`) added for debugging.
- **Windows CI timeout budgets** — Increased timeout budgets for unit, integration, and E2E tests on Windows to accommodate PowerShell overhead and file locking delays.

### Fixed

- **False "completed" status on billing errors** — The Claude SDK returns billing failures as `subtype: "success"` with `is_error: true`. The runtime now distinguishes real success from disguised API errors, correctly marking codons as "failed" instead of "completed".
- **Idle timeout timer leak** — Fixed a timer leak in `withIdleTimeout` when `iterator.next()` rejects before the timeout fires.
- **NPX init E2E flakiness** — Resolved cache corruption and timeout issues causing intermittent init test failures.
- **Deno version missing from startup banner** — `getRuntimeVersion()` now correctly reports the Deno version instead of falling through to Node.js detection.

## [0.4.1] - 2026-02-13

### Added

- **Rig setup telemetry events** — `rig_setup_completed` and `rig_setup_failed` are now captured by the telemetry collector. Previously the event names were defined but no code generated them.
- **`rollback-completed` idle reason** — New `server.idle` reason emitted after rollback completes without autostart, so TUI and clients know the server is waiting for input.
- **Sentinel `codon.completed` drain test suite** — 6 new unit tests verifying sentinels watching `codon.completed` fire correctly for all execution strategies.
- **TUI shutdown summary box** — When a hank finishes (success, failure, or user interrupt), the TUI now shows a prominent summary box with: codon count, total cost, duration, full clickable workspace path, and output directory path. On first successful run, includes a one-time star nudge for the GitHub repo.
- **TUI activity heartbeat** — After 10 seconds of no output (e.g., during large file generation), the TUI shows a ticking `Working... Xs` counter on the same line so it doesn't appear frozen. Clears automatically when new output arrives.
- **TUI resume hint on quit** — When the user presses `q` to interrupt a run, the TUI shows the `hankweave --execution <path>` command to resume.
- **Validation run hint** — After successful `--validate`, shows a copy-pasteable `hankweave <config> <data_path>` command. Uses the original URL for remote hanks.
- **`outputDirectory` in `server.ready` event** — The output directory path is now included in the `server.ready` WebSocket event so TUI and clients know where outputs will be copied.
- **First-success tracking** — `firstSuccessAt` field added to `~/.hankweave/telemetry.json` to track when a user's first successful hank run occurred (used for the star nudge).

### Changed

- **TUI rollback now auto-restarts execution** — Rollback commands from the TUI (`[r]` menu) now send `autoRestart: true` instead of `false`. If `config.autostart` is enabled (the default), execution resumes automatically from the rollback point. Users running with `--no-autostart` are not affected.
- **TUI idle state display** — `server.idle` events now render as a prominent "Waiting for Input" box with contextual command hints (e.g., `[n] start next codon  [r] rollback  [q] quit`) instead of dim text. Hints adapt based on why the server is idle (rollback, codon completion, startup, all-done).
- **TUI rig setup events** — `rig.setup.completed` and `rig.setup.failed` now render properly (green check with duration / red cross with failure type) instead of showing as "Unknown Event" with raw JSON.
- **Wizard demo output path** — The demo wizard now shows the full resolved path for the output directory (Cmd/Ctrl-clickable) instead of a relative `./hankweave-demo-output`.
- **Remote hank cache: hash-based freshness** — Branch caches now validate via `git ls-remote` (a single lightweight network roundtrip) to check if the remote tip has new commits, replacing the previous 1-hour TTL. Tags/commits remain cached indefinitely. Falls back to cache if offline.
- **Strict hank file validation** — `hankFileSchema` now uses `.strict()` to catch unrecognized root-level fields (e.g., `outputFiles` at hank root instead of codon level). Error messages detect codon fields placed at root and suggest where to move them.
- **CLI: single remote URL treated as hank path** — A single positional argument starting with `https://`, `http://`, or `git@` is now correctly treated as a hank path instead of a data path. Fixes `--validate` and bare execution of remote hanks.
- **Emoji-free CLI output** — Replaced all emoji characters (🔍📁🏃❌🌐📦✨⚠️🎮) in startup, validation, and error output with ASCII symbols (`>`, `✓`, `✗`, `!`, `+`) for a consistent terminal aesthetic.
- **Validation summary box alignment** — Fixed "GOOD TO RUN!" box top border width to match the bottom border.
- **Sentinel docs improved** — Added execution model section (blocking vs non-blocking at codon boundaries), "note-takers not editors" capabilities callout, sentinel-vs-codon guidance, unidirectional data flow pattern, event routing rules, and shared-file antipattern warning. Driven by customer feedback on sentinel complexity.
- **Sentinel config reference updated** — Event types table split into routed/not-routed sections with warning that `sentinel.*` events never fire triggers.
- **Execution flow docs updated** — Added "Routed to Sentinels" column to event categories table and two-phase drain description.
- **Public README improved** — Expanded FAQs with new sections (Understanding Hankweave, Using Hanks), added MCPs rationale, codon data flow, information sharing between codons, and interactive-vs-hermetic comparison with Claude Code.
- **Release script overhauled** — Two-phase release with full dry-run validation before any changes. `--dry-run` flag validates the entire pipeline (merge feasibility, schema generation, typecheck, lint, tag availability). `--yes` flag enables headless/agent execution. Automatic rollback on failure.
- **Public sync: `.github/actions` stripped** — Composite actions (setup-environment, run-tests, dump-test-logs) are now excluded from the public repo snapshot since they're only used by private CI.
- **Public sync: broken scripts removed from `package.json`** — `release:patch`, `release:minor`, `release:major` scripts are now stripped during public transformation since `release.ts` is not included.

### Fixed

- **Sentinels watching `codon.completed` now reliably fire** — Added a second sentinel queue drain after the `codon.completed` event emission. Previously, sentinels triggered by `codon.completed` had their work silently dropped during unload. Affects all execution strategies (immediate, debounce, count, timeWindow).
- **Telemetry shutdown: `run_started`, `run_completed`, `$ai_trace` events missing** — The `RunCompleted`/`RunFailed` state transitions clear `currentRunId`, causing `getCurrentRun()` to return `null` when telemetry tried to build the shutdown payload. Run data is now captured before the transition.
- **Telemetry E2E tests disabled by Cursor's `CI=1`** — Happy-path test now clears the `CI` environment variable so telemetry debug mode works when running from Cursor's terminal.
- **Structured output E2E test calling Opus instead of Haiku** — Model auto-discovery now prefers haiku before falling back to first-available, preventing 15s timeouts and unnecessary spend.
- **E2E event integrity false positive** — Relaxed duplicate `assistant.action` detection threshold from >1 to >3, since agents legitimately produce identical thinking/message patterns across codons.
- **Output directory path resolution** — Absolute paths passed via `-o` (e.g., `-o /Users/.../output`) were concatenated onto CWD by `path.join`, creating deeply nested directories instead of writing to the intended location. The `outputDirectory` is now resolved to an absolute path once at config assembly time using `path.resolve`. Also affects the wizard demo flow.
- **Output file copy source** — `outputFiles` glob patterns were resolved against `executionPath` (the outer system directory) instead of `agentRootPath` (where the agent actually works). Since execution isolation (v0.2.0) moved agent work into `agentRoot/`, the globs matched zero files and nothing was copied. Changed the `copyFiles` source to `agentRootPath`.
- **TUI shutdown summary timing** — The "Run Complete" summary box now prints on WebSocket disconnect (always last) instead of on the "All codons completed" info event (which fired before sentinel shutdown output). A brief one-liner provides immediate feedback when codons complete.

## [0.4.0] - 2026-02-13

Internal release. See v0.4.1 for combined public release notes.

## [0.3.0] - 2026-02-12

### Added

- **Welcome wizard** — First-run experience when running `hankweave` with no arguments
  - Animated 4D tesseract splash screen with depth-aware teal/amber color gradient
  - Automatic environment detection (Claude Code, Codex, Gemini CLI + API keys)
  - Bordered environment panel with clear found/not-found status and help links
  - Menu: try demo hank, init new hank, open docs/GitHub/launch page
  - Demo hank flow with time/cost warning (~5-10 min, ~$0.50-1.00), data folder picker, and `-o` output copy
  - Init hank flow with file tree preview and next-steps guidance
  - Non-TTY fallback with static text for CI/piped environments
  - Runner detection (npx vs bunx) for accurate command suggestions
  - Uses `@clack/prompts` for interactive elements

- **Shared color palette** (`server/wizard/colors.ts`)
  - 24-bit RGB color functions anchored to the tesseract's amber/teal scheme
  - Box-drawing helper with rounded corners and optional title
  - ANSI-aware string width utilities (`visibleLength`, `padVisible`)

- **`.gitignore` in init template** — Scaffolded hanks now include `.gitignore` for `.hankweave/`, logs, and `node_modules/`

- **Example hanks and learning materials**
  - Clausetta example hank (shim builder) with full eval suite
  - Plan-gen-v2 example hank (general planning workflow)
  - `hank-basics.md` guide

- **Force shutdown command** (`server.force_shutdown`) — new WebSocket command that immediately kills agent processes and exits. Clients can send this during a graceful shutdown to skip the wait.
- **Second-press force quit in TUI** — pressing `q` or Ctrl+C a second time during graceful shutdown triggers an immediate force exit with SIGKILL escalation. The TUI now shows "press q again to force quit" during shutdown.
- **Shutdown info event** — server emits an `info` event to all connected clients when entering graceful shutdown, enabling external clients to show status and send `server.force_shutdown` if needed.

### Changed

- **CLI startup reordered** — Welcome wizard, `--init`, `--attach`, and `--help` now exit early before heavy config resolution and SDK checks
- **Init template README updated** — Accurate file list, full model examples, running instructions, and learn-more links
- **Banner links updated** — Blog link replaced with launch page (`southbridge.ai/hankweave`)
- **README.md trimmed** — Detailed documentation moved to docs site
- **SIGINT/SIGTERM signal handling** — second signal now escalates to force shutdown instead of being silently ignored.

### Fixed

- **Basic TUI box overflow** — `drawBox()` now caps width at `min(terminalWidth, 120)` and word-wraps long content lines. Fixes sentinel output boxes stretching to hundreds of columns.
- **Tesseract aspect ratio** — Side-by-side mode no longer squishes the tesseract vertically. `scY` is now derived from `scX` with character aspect ratio correction instead of scaling independently with terminal height.
- **Remote hank branch fallback** — `main` → `master` fallback now works on cached repos (previously only worked on initial clone). Fixes "pathspec 'main' did not match" errors on second fetch.
- **HTTP status code** — Non-WebSocket requests to the server now return 400 instead of 426.
- **Telemetry shutdown** — `sendRunTelemetry` now uses `getCurrentRun()` instead of looking up by a potentially-cleared run ID.
- **Critical: Claude Code abort controller never reached the SDK** — the abort controller was created _after_ building SDK options, so the SDK received `undefined` and created its own internal controller. `kill()` was aborting a controller the SDK didn't know about. The child process never received SIGTERM via abort. Fixed by creating the controller before building options.
- **Orphaned agent processes on shutdown** — `ClaudeAgentSDKManager.kill()` now properly waits up to 5 seconds for the SDK query to complete after aborting, instead of returning after 100ms. This ensures the child process has time to exit before the server calls `process.exit()`.
- **ShimProcessManager SIGKILL escalation was dead code** — the kill wait loop checked `ChildProcess.killed` (true when signal is _sent_) instead of actual process exit. The interval resolved on the first tick and SIGKILL was never reached. Fixed to check whether the process reference has been cleared by the exit event handler.

## [0.2.3] - 2026-02-10

### Added

- **GPT-5.3 Codex model support** (PR #105)
  - Added `gpt-5.3-codex-high` and `gpt-5.3-codex-xhigh` model definitions
  - Reasoning effort specifiers parsed from model ID suffix (e.g., `-high`, `-xhigh`)
  - Load-time assertions verify model resolution correctness

- **Anonymous Telemetry** (ENG-12, PR #100)
  - Privacy-preserving usage analytics via self-hosted PostHog

- **New server events**
  - `rig.setup.completed` — emitted after rig setup with duration, command count, and checkpoint status
  - `rig.setup.failed` — emitted on rig setup failure with classified failure type (`command_failed`, `timeout`, `other`)
  - `loop.iteration.completed` — emitted per loop iteration with duration, cost, token usage, and termination reason

### Changed

- **Codex SDK upgraded to v0.98.0** (PR #104, PR #105)
  - Updated `@openai/codex-sdk` from `^0.87.0` to `^0.98.0`
  - New `webSearchMode` parameter support (replaces boolean `webSearchEnabled`)
  - Config overrides support via new `config` constructor option with TOML serialization
  - Thread resume (`args.threadId`) now passed before `--image` flags (ordering fix)

- **Codex shim streaming rewritten for incremental deltas** (PR #104)
  - Shim now tracks `lastEmittedAssistantText` and `lastEmittedReasoningByItemId` to compute true deltas
  - Previously re-emitted full accumulated text on each update, causing duplicate content in streaming output
  - Reasoning text deltas now tracked per-item via Map for correct multi-item reasoning streams

- CLI startup reordered: config resolution now happens before mode branches (init, attach, validate, cleanup) so all code paths have access to resolved config and telemetry

## [0.2.2] - 2026-02-09

### Fixed

- **Codon env variables not available in rig setup and beforeCopy commands** (PR #103)
  - Codon `env` variables were only passed to the Claude/shim process, not to `rigSetup` or `beforeCopy` commands
  - Shell expansions like `${MY_VAR}` in rig commands now correctly resolve instead of expanding to empty strings
  - `runCommand()` now accepts and forwards codon env variables to `spawn()`

## [0.2.1] - 2026-02-08

### Added

- **HTML Comment Stripping in Prompts** (ENG-158)
  - HTML comments (`<!-- ... -->`) are now automatically stripped from all prompts before sending to LLM
  - Applies to system prompts, user prompts, and template variable processing
  - Trailing newlines are also consumed to prevent blank line accumulation
  - Useful for adding internal notes and documentation that shouldn't reach the model

- **Output File Conflict Resolution** (ENG-115)
  - Automatic handling of filename collisions when copying output files
  - Conflicting files are renamed with format: `file_<counter>_<timestamp>.ext` (e.g., `report_1_1738678800.pdf`)
  - Preflight warnings shown when output directory is non-empty
  - New `resolveFileConflict()` utility with safety limit (max 100 conflicts)
  - Server emits info events with conflict details for client awareness
  - Updated `copyFiles()` returns conflict information for post-copy processing

- **Headless Autostart Control** (ENG-180)
  - New `requestAutostart()` method for idempotent codon execution triggering
  - Headless mode now automatically starts execution without waiting for client connection
  - Prevents race condition where both headless startup and client handshake trigger autostart
  - Smart exit codes: 0 for success/user shutdown, 1 for codon failure (based on run status)

### Changed

- **Dynamic Port Allocation by Default** (ENG-179)
  - Default WebSocket server port changed from 7777 to 0 (OS-assigned ephemeral port)
  - Prevents port conflicts when running multiple Hankweave instances
  - Startup sequence reordered: WebSocket server binds first, then proxy on `actualPort + 1`
  - Lock file now updated with actual ports after binding
  - `start()` method now returns actual port for callers
  - CLI help text updated to reflect auto-selection behavior
  - Proxy falls back to dynamic port if preferred port unavailable

- **`shutdown()` signature enhanced** (ENG-180)
  - New optional parameter: `shutdown(reason, exitProcess = true, exitCode?)`
  - Exit code can now be explicitly set or auto-determined from run status
  - Fully backward compatible with existing `shutdown(reason)` and `shutdown(reason, exitProcess)` calls

- **Cleaner Startup Logs**
  - Removed noisy `[MODULE]` debug output from startup
  - Version and platform info now displayed in a clean rounded box matching codon display style
  - Execution info grouped together: status, source, path, and SDK versions
  - Paths shortened with `~` for home directory
  - Suppressed verbose "Calculating data signature..." message
  - SDK managers now return structured info instead of printing directly

### Fixed

- **Critical: Dynamic Port Display Bug**
  - Fixed banner showing `ws://localhost:0` instead of actual assigned port
  - TUI was attempting to connect to port 0, causing immediate connection failure
  - Now correctly reads actual port from crossws Bun adapter via `.bun.server.port`
  - Affects all dynamic port allocations (default behavior)

- **Critical: HTTP Request Crash in Headless Mode**
  - Fixed crash when server receives HTTP requests (curl, browser, health checks)
  - Previously crashed with "fetchHandler is not a function" error
  - Now returns helpful JSON error message directing users to WebSocket endpoint
  - Particularly important for CI/CD environments where stray HTTP probes could kill entire runs
  - Added CORS headers for better browser compatibility

- **Sentinel Output Path Resolution**
  - Sentinel output paths with `/` (including `./`) now correctly resolve relative to `agentRootPath`
  - Previously, all explicit paths resolved relative to `executionPath` (outer directory)
  - Filename-only paths continue to use managed directory: `.hankweave/sentinels/outputs/{id}/`
  - Allows sentinels to write outputs directly to agent workspace (e.g., `./analysis.log`)
  - Path safety validation updated to allow paths within both `executionPath` and `agentRootPath`

## [0.2.0] - 2026-02-03

### Added

- **Execution Isolation (Hidden Execution Area)**
  - New directory structure separates agent workspace from system files
  - `agentRoot/` - Agent's workspace where all work happens (Git work tree)
  - `rigArchive/` - Archive storage for `archiveOnSuccess` feature
  - `.hankweave/` - System files (checkpoints, logs, manifest) hidden from agent
  - Template variables (`<%AGENT_ROOT%>`, `<%PROJECT_DIR%>`, `<%EXECUTION_DIR%>`) all resolve to `agentRoot/`
  - `server.ready` event now includes `agentRootPath` in addition to `executionPath`

- **Rig Archiving (`archiveOnSuccess` field)**
  - New `archiveOnSuccess` field on codons and loops to archive files after successful completion
  - Files are moved from `agentRoot/` to `rigArchive/<codonId>/` preserving directory structure
  - Loop-level archives create iteration-specific directories: `rigArchive/<loopId>-<iteration>/`
  - Archive manifest tracks all archived files at `.hankweave/archive-manifest.json`
  - Supports glob patterns for specifying files to archive
  - New events: `archive.completed`, `archive.partial` for tracking archive operations

- **Rollback Archive Restoration**
  - When rolling back, archived files are automatically restored from `rigArchive/` to `agentRoot/`
  - Archive manifest is updated to remove entries for rolled-back checkpoints
  - Empty archive directories are cleaned up after restoration
  - New `rollback.archiveRestore` event emitted with details of restored files

### Changed

- Renamed checkpoint git directory from `.git` to `.hankweavecheckpoints` to prevent Git submodule detection when committing execution environments (ENG-178)
  - Existing execution environments are automatically migrated on startup
  - Backup directories (from `--start-new --force`) are also migrated when main checkpoint needs migration
  - File resolver updated to exclude the new directory name from checkpoints
- `beforeCopy` commands in `outputFiles` now only run when `outputDirectory` is configured
  - Previously, `beforeCopy` would run even if there was no output directory to copy to
  - This prevents unnecessary command execution and potential errors
- Process managers now use `agentRootPath` as working directory (previously `executionPath`)
- `PromptBuilder` simplified to only require `agentRootPath` (removed unused `executionPath` parameter)

## [0.1.48] - 2026-01-31

## [0.1.47] - 2026-01-31

### Added

- **ASCII structure visualization** (ENG-175)
  - Visual tree diagram of hank structure appears in both `--validate` mode and before normal execution
  - Hierarchical numbering: [1], [2], [2.1], [2.2], [3] for clear codon references
  - Flow arrows (↓) showing execution order between codons
  - Rounded box corners and loop body boxes with visual grouping
  - Color output when running in terminal (auto-disabled when piped)
  - Prompt line counts (e.g., "prompts: 2 (347 lines)") for at-a-glance sizing
  - Terminal-width-aware rendering that adapts to narrow terminals

- **OpenAI Codex CLI support** (PR #77)
  - Run codons using OpenAI models (GPT-4.1, GPT-5.2 variants) via the Codex CLI
  - Platform-specific Codex binary extraction from `@openai/codex-sdk` package
  - Automatic binary detection: uses `node_modules` in dev, extracts to `~/.hankweave/codex-sdk/<version>/` for compiled executables
  - Self-test functionality verifies Codex installation and API key configuration
  - Multiple auth methods supported: `~/.codex/auth.json`, `CODEX_API_KEY`, or `OPENAI_API_KEY` env vars
- **Multi-OS CI testing** (PR #77)
  - CI now runs on Ubuntu, macOS, and Windows
  - E2E tests with retry logic for flaky network conditions
  - Platform-specific test configurations
- **Reusable runtime extractor base** (PR #77)
  - Shared utilities for embedded file extraction, versioning, and caching
  - Handles Bun virtual filesystem paths correctly across platforms
  - Used by Claude SDK, Codex, and shim extractors

### Changed

- **Refactored runtime extractors** (PR #77)
  - `claude-runtime-extractor.ts`: Migrated to base extractor (-215 lines)
  - `shim-runtime-extractor.ts`: Migrated to base extractor (-186 lines)
- **CI workflow enhancements** (PR #77)
  - Added `setup-environment` composite action for Bun, Node.js, and agent auth setup
  - Added `dump-test-logs` composite action for better CI debugging
  - Codex auth via `~/.codex/auth.json` from CI secrets
- **Line ending consistency** (PR #77)
  - `.gitattributes` now enforces LF line endings for text files
  - Prevents CRLF issues that break shell scripts on Windows

### Fixed

- **Comprehensive Windows compatibility fixes** (PR #77)
  - File URL parsing: Use `fileURLToPath()` instead of manual parsing for cross-platform paths
  - Path duplication: Fixed `path.join()` with absolute paths in `HankweaveRuntime` constructor
  - Directory cleanup: Added `rmSyncWithRetry()` with exponential backoff for Windows file locks
  - Build script: Replaced Unix commands (`cp -r`, `chmod`) with cross-platform Node.js APIs
  - Double extension: Prevented `hankweave.exe.exe` on Windows builds
  - NPX discovery: Set `NPM_CONFIG_USERCONFIG` so npx finds `.npmrc` on Windows
  - Codex on Windows: Guide model to use `Write` tool instead of PowerShell commands

## [0.1.46] - 2026-01-27

### Added

- **CLI attach mode** (`--attach` flag) (PR #87, ENG-103)
  - Connect TUI to an already-running server in read-only mode
  - Reads port from execution directory's lock file, or use `--port` to specify directly
  - Commands are disabled in attach mode; press `q` to disconnect without stopping server
- **Required environment variables validation** (`requirements.env`) (PR #87, ENG-121)
  - Declare required env vars in hank.json: `"requirements": { "env": ["ANTHROPIC_API_KEY"] }`
  - Validation runs during both `--validate` and normal startup (fail-fast)
  - Supports `HANKWEAVE_` prefix: `HANKWEAVE_API_KEY` satisfies requirement for `API_KEY`
- **Global system prompts** (`globalSystemPromptFile`/`globalSystemPromptText`) (PR #87, ENG-122)
  - Apply a system prompt to ALL codons in a hank
  - Configure via file path(s) or inline text in hank.json
  - Global prompt is prepended before codon-specific system prompts
- **Rig setup visibility events** (PR #87, ENG-102)
  - Emits `info` events for rig setup start, per-operation progress, and completion
  - TUI formats these events with distinct styling for better visibility
  - Completion event includes duration and success/failure counts
- **`--ignore-rig-failures` CLI flag** (PR #87, ENG-119)
  - Global override to treat all rig setup operations as `allowFailure: true`
  - Useful for resume workflows where rig setup already completed partially

### Changed

- **Directory-aware config resolution** (PR #87, ENG-139)
  - `hankweave ./project/` now finds `./project/hank.json` automatically
  - Data directories containing hank.json are auto-discovered when no explicit config specified
- Lock file now includes `port` field for attach mode discovery
- Refactored prompt building into shared `PromptBuilder` class (used by both SDK and shim managers)
- `loadCodonSequence()` now returns `{ codons, globalSystemPrompt }` object (internal API change)
- Release script now regenerates JSON schemas before commit (ensures schemas are fresh in tagged releases)
- Improved changelog validation with confirmation prompt for empty release notes

### Fixed

- **Symlink copy errors in outputFiles** (PR #87, ENG-125)
  - Added `verbatimSymlinks: true` to `fs.promises.cp()` - symlinks are now preserved during copy
  - Fixes `EINVAL` errors when copying directories with `node_modules/.bin/` symlinks
- Fixed flaky NPX E2E test in CI by adding retry logic (2 attempts) and disabling npm update/audit checks

## [0.1.45] - 2026-01-25

### Changed

- Internal release with build improvements
- Improved changelog validation with confirmation prompt for empty release notes

## [0.1.44] - 2026-01-25

### Added

- **JSON Schema support for editor autocomplete** (PR #84)
  - VS Code (and other editors) now provide autocomplete, hover docs, and validation for `hank.json` files
  - Schemas auto-generated from Zod definitions via `bun run generate-schemas`
  - `hankweave init` includes `$schema` in generated files
  - Running or validating auto-adds `$schema` if missing
  - Schemas served via unpkg CDN: `https://unpkg.com/hankweave@latest/schemas/hank.schema.json`
- **Stable data hashing for `--input` flag** (PR #84)
  - Inline/stdin input now creates content-addressed files in `~/.hankweave-cache/inputs/`
  - Same content produces same hash, enabling proper resume with `--execution`
- **`--ignore-data-mismatch` flag** (PR #84)
  - Allows resuming executions when data has intentionally changed
  - Shows warning but continues instead of failing
  - Properly relinks `read_only_data_source` to new data

### Changed

- **Renamed `recommendations` to `overrides` in hank.json** (PR #82)
  - `hank.json` files now use `overrides` instead of `recommendations` for model/settings
  - Old files with `recommendations` will need to be updated
- **Model override now actually works** (PR #81)
  - `--model` CLI flag now properly overrides all codon models
  - Override applied at config loading before validation
  - Simplified architecture: override logic centralized in `loadHankFile()`

### Fixed

- **Better validation error messages for hank files** (PR #80)
  - Errors now show codon ID and name for context
  - Unknown fields get "Did you mean X?" suggestions for common typos
  - Example: `systemPromptFile: Unknown field. Did you mean "appendSystemPromptFile"?`

## [0.1.43] - 2026-01-21

### Changed

- Temporarily disabled OIDC for public npm publishing (requires public package visibility)

## [0.1.42] - 2026-01-21

### Fixed

- Release script improvements for better reliability

## [0.1.41] - 2026-01-20

### Added

- **Public release infrastructure** (PR #79)
  - Two-repo model: private development, public release mirror
  - `hankweave` npm package now available publicly
  - Sync workflow transforms private repo → clean public releases
  - Internal files (`intermediates/`, `CLAUDE.md`, etc.) stripped from public releases

## [0.1.40] - 2026-01-20

### Changed

- Reverted to token-based npm publishing (OIDC requires public package)

## [0.1.39] - 2026-01-20

### Changed

- Switched to npm trusted publishing (OIDC) for secure, token-less releases with provenance attestation

## [0.1.38] - 2026-01-19

### Added

- `--version` CLI flag for printing version number without banner
- Debug directory support for shims (`--debug-dir` flag, logs stored in `.hankweave/logs/shim-debug/{codon-id}/`)

### Changed

- Package configuration:
  - Removed LICENSE field from package.json
  - Added homepage link to Terms of Service
  - Excluded README.md and LICENSE from published package files
  - Increased minimum Node.js version from 18.0.0 to 20.0.0
- Gemini shim consolidated to single `index.js` file (removed `index.mjs` and standalone README)
- Init command E2E test timeouts adjusted for reliability

## [0.1.36] - 2026-01-14

### Added

- Contributing documentation (CONTRIBUTING.md) with branch model and release workflow
- Comprehensive validation mode that performs preflight checks without creating directories
- Tests for validation mode behavior and data source overwriting
- Pre-flight checks in release script: branch verification, remote sync, and changelog validation

### Changed

- Improved execution directory behavior: `--start-new --force` now properly overwrites `read_only_data_source` link
- Refactored validation logic into separate `validate-command.ts` module for better separation of concerns
- Enhanced release automation with develop → release/alpha merge workflow
- Release script now validates changelog content before releasing
- CI now runs on both `develop` and `release/alpha` branches
- Config change warnings now skip when using `--start-new` (user explicitly wants fresh execution)
- Help text clarifications for `--validate`, `--start-new`, and `--force` flags

### Fixed

- Validation mode no longer creates execution directories (regression from ENG-90)
- Data source link now properly refreshed when using `--start-new --force` with different data

## [0.1.35] - 2026-01-13

### Changed

strandweave -> hankweave

## [0.1.34] - 2026-01-13

### Added

- CLI parser with modern space-separated flag syntax (`--flag value`) and comprehensive validation
- Remote strand support: run strands directly from Git URLs (GitHub, GitLab, Bitbucket)
- Remote strand caching system with TTL-based refresh for branches
- Prompt frontmatter: YAML metadata support in prompt markdown files (name, description, tags, version, author)
- Inline text input via `--input <text>` flag for quick data passing
- Stdin support for data input via `--data -` or positional `-` argument
- `--force` flag for running in existing directories with .strandweave/ (creates backups)
- Config change detection on resume with SHA-256 hash tracking and user warnings
- Positional argument support for strand and data paths with smart inference
- Non-interactive mode detection for CI/CD environments (respects CI env vars, test mode, TTY checks)
- Three-tier directory safety validation with user confirmation prompts
- Comprehensive CLI parser tests with 900+ lines of test coverage
- Version banner on startup showing Strandweave version

### Changed

- **BREAKING**: Renamed `trackedFiles` to `checkpointedFiles` in configuration schema for clarity
- TUI now enabled by default (use `--headless` to disable, replaces old `--basic` flag)
- CLI flag syntax: space-separated now preferred (e.g., `--port 8080` instead of `--port=8080`)
- Deprecated `--flag=value` syntax with migration warnings (still supported for backward compatibility)
- Improved help text with examples, positional argument documentation, and remote URL usage
- Execution setup enhanced with directory existence checks and user prompts
- Confirmation prompts now timeout after 30 seconds to prevent hangs
- Help text now shows both positional and flag-based argument formats

### Fixed

- Confirmation prompts now respect non-interactive environments (CI, tests, pipes)
- Directory safety validation with user prompts before potentially destructive operations

## [0.1.33] - 2026-01-12

### Added

- Verdaccio integration for local npm registry testing
- E2E test suite for package installation and executables
- Test utilities for binary file comparison and executable validation
- CI/CD workflows for automated building, testing, and publishing
- Support for testing executables on Linux x64/ARM64, macOS Intel/Apple Silicon, Windows x64

### Changed

- Improved test infrastructure with HankweaveServerTestInstance class
- Updated CI/CD workflows with comprehensive platform matrix testing
- Enhanced error handling and logging throughout runtime extraction

### Fixed

- Test helper utilities for cross-platform compatibility

## [0.1.32] - 2026-01-12

## [0.1.31] - 2026-01-12

## [0.1.30] - 2026-01-12

## [0.1.29] - 2026-01-12

## [0.1.28] - 2026-01-12

## [0.1.27] - 2026-01-12

## [0.1.26] - 2025-01-10

### Added

- NPX package distribution support
- Standalone executables for Linux (x64/ARM64), macOS (Intel/Apple Silicon), and Windows
- Runtime abstraction for Bun, Node.js, and Deno runtimes
- Embedded Claude Agent SDK and shim files in executables with runtime extraction
- CI/CD infrastructure for automated building, testing, and publishing
- Docker-based testing for executables
- Verdaccio integration for local npm registry testing
- Comprehensive E2E tests for package installation and executables

### Changed

- Package name to `@southbridgeai/hankweave` for scoped npm publishing
- Entry point from `server/index.ts` to `dist/index.js` (built artifact)
- Init command templates now inlined as strings (removed template files)
- Server implementation to use runtime-agnostic WebSocket abstraction
- Switched to Haiku for init command (cost-effective default)

### Fixed

- Windows file locking issues with retry logic
- Cross-platform path handling in build scripts
- Binary extraction on different platforms
