# shared

Single source of the code that several oh-my-omp repositories copy: each consumer declares the files it uses in `omomp-shared.json`, a push sync opens PRs with the copies, and each repository's check compares them byte for byte. The sync labels each PR it opens or updates `omomp:sync-pr`, which hands it to an agent through [github-agent-router](https://github.com/mouriya-devops/github-agent-router).

`deps.ts` is the dependency check every repository's check runs; the root defaults to the current directory.

- **`bun deps.ts check [root]`:** fails on a pinned dependency, a non-`*` peer, a legacy pi or typebox package, a tracked `declare module "@oh-my-pi/…"`, or an `@oh-my-pi/*` package that production code imports (any import, `export … from`, `import x = require(…)`, literal `import()` or `import("…")` type) without declaring it in `devDependencies`, so a fresh install for the type check would miss it. A package with a `bin` runs apart from omp and installs its host packages for real, so it may declare them in `dependencies` instead. Production code is what the [gate](#gate) counts as production; a repository the gate exempts has none.
- **`bun deps.ts host [root]`:** lists the `@oh-my-pi` packages the check upgrades to their newest release before type-checking: the ones `dependencies`, `devDependencies` and `optionalDependencies` declare.
- **`bun deps.ts host [root] --all`:** adds the `peerDependencies` ones and every `@oh-my-pi` package installed under `node_modules/@oh-my-pi/`, so the upgrade also moves the host packages the declared ones pull in.
- **`bun deps.ts freshness [root]`:** compares every `@oh-my-pi` package installed under `node_modules/@oh-my-pi/` with the `latest` dist-tag the npm registry reports for it (`$NPM_CONFIG_REGISTRY`, default `https://registry.npmjs.org`). It exits 0 when each one is at `latest` or newer. It exits 1 when any one is behind, printing `<package> <installed> -> <latest>` for each and the `bun update` command that upgrades them. It exits 3 when a lookup fails and none is behind, printing `<package>: npm latest unreadable: <reason>`.

## tool-entry.ts

`tool-entry.ts` is the registration entry every omomp plugin tool goes through: wrap the tool definition in `omompTool` before handing it to the host, both for `pi.registerTool(omompTool(definition))` and for every element of a new session's `customTools`. The wrapped definition keeps every property of the original, getters included, so a `description` or `parameters` getter is still read when the host reads it; the plugin's `execute` no longer deals with empty values or undeclared keys. `parameters` must be a schema built with `@oh-my-pi/omptype` (its zod-like facade or TypeBox): `omompTool` throws at registration when `parameters` is a plain property holding anything else, and a `parameters` getter is checked on each call instead.

A string field whose value must reach the tool exactly as the model wrote it — terminal input, find-and-replace text — is declared verbatim by wrapping its complete field schema: `chars: verbatim(z.string().optional().describe("…"))` for the zod-like facade, `verbatim(Type.Optional(Type.String({ description: "…" })))` for TypeBox. The declaration changes nothing the model is sent.

`omompTool` also checks the tool description when it registers the tool, and on every read when `description` is a getter; a definition without a `description` (one wrapped only to normalize arguments) is not checked. The description is a body under 100 characters (Unicode code points, surrounding whitespace excluded) saying what the tool is for, optionally followed by a blank line, `Topics — read the one a call needs before making it:` and one ``- `help://<tool>/<topic>` — <when to read>`` line per topic, with nothing after the last one. The topics the index lists must be exactly the keys `docTopics()` returns. Anything else throws `omompTool(<tool>): …` naming each problem, so the plugin fails to load.

### Increments on omp's own tools

`nativeToolIncrement(session, owner, name, increment)` is the entry for a tool that adds to one the session already has: `pi.registerTool(nativeToolIncrement(session, "<plugin>", "bash", { … }))` from `session_start`, with the calling agent's session. `increment` names only what changes; everything else — parameters, a long native description, approval, render hooks, topics — is the live tool's own. Increments of several owners on one tool add up, the later one winning a field both name. To add only topics, use [`addSessionToolTopics`](#internal-urlts-topics-for-existing-tools), which leaves the tool definition alone. A plugin that defines a tool's whole parameter set itself registers it with `omompTool`.

- **Execution:** without an `execute`, a call runs omp's built-in tool through `ctx.invokeTool`. An `execute` can handle some calls and pass the rest to `ctx.invokeTool`. One owner per tool and session may declare `execute`; a second one throws, naming both.
- **Topics:** `help://<tool>` lists the native topics, then each owner's current `docTopics`, then the ones added with `addSessionToolTopics`; when a name is taken, the earlier one keeps its body.
- **Description and parameters:** a `description` in the increment passes the same check as in `omompTool`, against the increment's own topics; `parameters` in the increment get the same empty-value handling as in `omompTool`.
- **What omp changes on registration:** omp treats the copy as an extension's tool. It moves after the built-in ones in the tool list, once, at session start; a tool without render hooks of its own (every built-in one) draws the generic card unless the increment brings `renderCall`/`renderResult`; and omp appends the built-in tool's delegation guidance to the description (`task` has one).
- **Streaming:** the copy has no `openArgStream` and no `speculation`: omp keeps their state by tool call id, and `ctx.invokeTool` runs the built-in tool under another id.

The model-visible behaviour:

- **Empty means not passed.** By the declared field type: a string field whose value trims to nothing, `[]` on an array field, `{}` on an object field, and `null` on any field are all the same as omitting the field. A required field given an empty value is refused exactly as if the field were missing. `0`, `false`, enum members, and the text `"[]"`/`"{}"` written on a string field are real values, never empty. Fields nested inside objects behave the same way; an object whose fields all drop out this way counts as empty itself.
- **Verbatim string fields:** only `""` counts as not passed; whitespace-only values reach the tool unchanged.
- **Empty array elements are a refusal (except all-blank string arrays).** An optional string array whose every element trims to nothing (such as `[""]` emitted for a strict-schema `min(1)` array) counts as omitted. Any other empty array element — including a blank string mixed with real elements, a `null` element, or an object element whose fields all drop out — refuses the whole call; the refusal names the field path and the element index. Elements are never silently dropped.
- **Everything else is the host's validation.** Type errors, values outside an enum, and missing required fields are refused with the host's `Validation failed for tool` text; the host's repairs (stringified arrays, double-encoded keys, flattened array paths, enum whitespace, a single value wrapped in an array) apply before the tool runs. Keys the parameters do not declare never reach `execute`.

## internal-url.ts: topics for existing tools

`addSessionToolTopics(session, owner, docs)` adds `help://<tool>/<topic>` topics to tools the session already has, omp's own included. Call it from `session_start` with the session of the calling agent (`AgentRegistry.global().get(ctx.agent.id)?.session`, narrowed with the host's `isLocalAgentSession`), in main and sub sessions alike; it extends only those tools' `docTopics`, so omp's own `help://` serves the added topics and the tool definitions the model is sent stay the same.

- **Order:** `help://<tool>` lists the tool's own topics first, then the added ones.
- **Owner:** a later call by the same `owner` in the same session replaces the topics of its previous call; other owners' topics stay. Added topics belong to the session: a tool registered through `nativeToolIncrement` keeps serving them when it is copied or registered again. Any other tool that is registered again serves them after the owner's next call.
- **Result:** `rejectedTopics` names each topic whose name the tool already had, which keeps its existing body; `missingTools` names each tool the session does not have.

## Execution primitives (`model-policy.ts`, `shared-judge.ts`, `shared-llm.ts`, `shared-agent.ts`)

Four composable modules standardize how non-subagent extensions select models and execute JUDGE, LLM, and isolated strategy-agent workloads without duplicating host role resolution or session wiring:

- **`model-policy.ts`:** unified `ModelSlot` resolution (`smol`, `memory`, `advisor`, `session`, `explicit-role`) over omp native `MODEL_ROLES` without silently falling back to `default`. Exposes `resolveModelSlot`, `resolveOnlineRoleModels`, `resolveExplicitRoleChain`, `roleBinding`, `bindingProviders`, `reasoningOptionsFor`, `parseThinkingChoice`, `findLiveSession`, and `modelLabel`.
- **`shared-judge.ts`:** Layer 1 closed-form judgment entry (`openSharedJudge`) for binary/enum/scored questions. Resolution order: explicit `overrideRole` (if bound by user) → host `resolveJudge(deps)` (preserving native judge semantics and never falling back to chat LLM after a native judge failure) → `@smol` fallback via `TextJudge` only when the host judge role resolves no candidate (`fallbackToSmol !== false`) → optional `session.model` fallback (`includeSessionFallback: true`) → `{ kind: "inactive" }`.
- **`shared-llm.ts`:** Layer 2 stateless LLM completion and streaming (`runSharedCompletion`, `streamSharedCompletion`) over `ModelSlot` candidates without spawning an `AgentSession`, with structured `parse` retry, timeout/abort handling, and typed discriminated outcomes.
- **`shared-agent.ts`:** Layer 3 isolated strategy/tool-loop agent (`openIsolatedAgent`, `runIsolatedAgent`) for reviewers, advisors, and rule agents that need multi-step tool execution inside an in-memory `AgentSession` (`taskDepth: 1`, `disableExtensionDiscovery: true`, `restrictToolNames: true`, optional `isolatedRegistry` / `noContextFiles`, custom tools via `customTools: [omompTool(...)]`, and inline `hooks` / `preparedExtensions`).

## Host test helpers

Four files for a consumer's tests, copied like any other shared file:

- **`host-probe.ts`:** `probeMembers(target, { name: kind })` reads each named member of a host object or module with `Reflect.get`, prototype chain included, and returns the members that are not of the expected kind (`function`, `object`, `string`, `number`, `boolean`, or `present` for anything but `undefined`); `describeProbeGaps(owner, gaps)` renders them. A host probe test (`host-*.test.ts`, see [Gate](#gate)) uses it to fail as soon as the host drops or renames what a boundary module reaches for.
- **`omp-trace.ts`:** drives a real `omp --mode rpc` against a scripted model, importing only `node:*` and `@oh-my-pi/omptype/zod`.
  - `startScriptedProvider(script)` serves OpenAI chat completions on `127.0.0.1`, streamed or not: each turn answers with optional thinking (`reasoning_content`), text and tool calls. The script is `{ kind: "by-model", turns }`, a queue of turns per model id, or `{ kind: "dynamic", reply }`, a function of each request. A request the script leaves unanswered gets the text `ok`. Every request is kept in `requests` with its position, model, messages, tools, tool names, raw body and the reply it got; JSON posted to `observeUrl` is kept in `observations`.
  - `modelsConfig(baseUrl, models)` and `modelsYaml(baseUrl, models)` declare those models under the provider `scripted`. The thinking dialect is declared, so omp sends no thinking probe that would take a scripted turn.
  - `runOmpRpc(spec)` starts the given `omp` with its own `HOME`, agent directory, daemon directory, session directory, `config.yml` (the given keys over quiet defaults: no skills, no splash, no Spotlight), `models.yml` and agent files, all under one `/tmp` directory it removes afterwards. It sends each step's prompt after the step's `before` hook and waits until the step's `settled` test holds, by default the prompt's `prompt_result`. It returns every RPC frame, chunked frames reassembled, with the outcome (`settled`, `not-ready`, or `unsettled` at a step) and how the process ended.
  - `wireMessage(message)` reads a wire message's role and text. `prefixViolations(requests)` reports each request in the given order whose tool list or earlier messages differ from the previous request's; pass one model's requests.
  - The scripted provider stands in for the model and nothing else: rate limits, provider-side state and other wire APIs are outside what a run shows.
- **`host-stub.ts`:** `stubExtensionApi(members)` and `stubExtensionContext(members)` build a full `ExtensionAPI` or `ExtensionContext` of `@oh-my-pi/pi-coding-agent` from just the members a test gives, with no cast: each given member must match the host's own signature, so a host signature change fails the consumer's type check. Reading a required member the test did not give throws `UnstubbedHostMember` naming it; optional members not given read as `undefined`. The stubs list every host member, so a host release that adds or removes one fails the type check here until the stub follows it.
- **`ui-e2e.ts`:** zero-dependency declarative SDK (`defineUiE2eSuite`, `tuiStyleKey`, `tuiStylesDiffer`, `ternStyleKey`, `ternStylesDiffer`) for plugin-owned dual-backend UI E2E suites (`tests/ui-e2e.suite.ts` or `test/ui-e2e.suite.ts`), executed locally by `bun e2e.ts`. A scenario may declare a pre-launch `fixture` and a `session` mode ([run isolation and lifecycle](#dual-backend-ui-e2e-e2ets)).

## Dual-backend UI E2E (`e2e.ts`)

`bun e2e.ts <repository root> [--backend both|tui|tern] [--gate-only] [--require-tern] [--filter <substr>] [--log-dir <dir>]` (or `bun e2e.ts --all [--workspace <dir>]`) runs local on-demand UI E2E verification without blocking CI:

- **Surface coverage gate (`lib/ui-e2e/surface-gate.ts`):** statically discovers every UI/E2E surface registered in production code (`registerAssistantThinkingRenderer`, `registerMessageRenderer`, `registerTool` with `renderCall`/`renderResult`, `setWidget`, `setStatus`, `ctx.ui.custom`, `registerCommand`, and Tern stylesheets) and verifies each is bound in `tests/ui-e2e.suite.ts` (or `test/ui-e2e.suite.ts`) via `defineUiE2eSuite(...)` across required backends (or carries a reasoned exemption), with non-empty `activationMarkers` and zero orphan bindings.
- **Run isolation and lifecycle (`lib/ui-e2e/scenario-run.ts`, shared by both backends):** each scenario run gets its own `/tmp` directory with a home, an agent directory and an empty `work` directory as `cwd`, and the default `models.yml`, `config.yml` (`auth.encrypt: false`, `disabledProviders` set to every provider id of omp's provider registry, so omp queries no provider's model catalog) and, with `pluginSettings`, `plugin-overrides.json`.
  - `omp` runs with `HOME`, `PI_CODING_AGENT_DIR`, `OMP_DAEMON_DIR` and `XDG_CONFIG_HOME`/`XDG_DATA_HOME`/`XDG_STATE_HOME`/`XDG_CACHE_HOME` inside that home, `NODE_ENV=test`, `BUN_ENV=test`, `OMP_AUTH_ENCRYPT=0` and the observer URL, so it never touches the OS keychain or the user's configuration. A scenario `env` or fixture `env` naming any of these fails the run.
  - A scenario `fixture(context)` runs after those files are written and before `omp` starts. It gets the run's `backend`, `cwd`, `homeDir`, `agentDir`, `providerBaseUrl`, `observeUrl` and an isolated `env` for the subprocesses it starts (`git init`). It may write workspace files or session files and rewrite `models.yml`. It may return `env` and `extraArgs` for this run and a `cleanup` that runs once `omp` has exited, whether the run passed, timed out or failed, before the directory is removed. A failing `cleanup` fails the run.
  - A scenario `session` picks the session flags: `ephemeral` (default, `--no-session`), `persist` (saved under the isolated agent directory) or `{ kind: "resume", file }`, which opens `file` (relative to `cwd`, inside the run directory, typically written by the fixture) with `--resume=<path>`. `extraArgs` cannot carry session flags.
  - `test/fixtures/ui-e2e-replay` is a plugin whose suite exercises both: `bun e2e.ts test/fixtures/ui-e2e-replay`.
- **omp TUI backend (`lib/ui-e2e/tui-runner.ts` + `vt-screen.ts`):** drives the isolated `omp` in a PTY against a scripted multi-model provider, parsing the full ANSI stream into a styled VT cell grid (`@xterm/headless`).
- **Tern GUI backend (`lib/ui-e2e/tern-runner.ts`):** drives the isolated `omp` inside headless `tern serve` (normal Tern configuration, explicit `--control`, clean `quit` on teardown; the pane's launch script exports the run's variables with the locked ones last), exposing `tree`, `dump` computed CSS styles and rects, `findByText`, click/key/type, light/dark appearance, `--css` injection and `shot` PNGs.
- **Live & persisted logs (`lib/ui-e2e/logger.ts`):** streams timestamped gate/spawn/step/provider/stall progress in real time and always writes `run.log`, `<scenario>.<backend>.omp.log`, `<scenario>.<backend>.provider.json`, TUI HTML/annotated/raw ANSI snapshots, Tern `ctl` transcript/PNG/`.layout.json`/`tern-serve.log`, and `<repo>/index.html` into `--log-dir` (default `/tmp/omomp-ui-e2e-logs/<stamp>-<pid>`).

## Gate

`bun deps.ts gate [root] [--summary <file>]` checks a repository against the omp host it installed: run it after `bun install` and the host upgrade, from a checkout of this repository whose own dependencies are installed (it uses this repository's `typescript`).

- **Shape:** the repository's shape comes from what it already declares, with no list kept anywhere: `shared-source` (`package.json` named `omomp-shared` with `src/`), `config-bundle` (`agent/extensions/` with `agent/extensions/_shared/package.json`), `plugin-single` or `plugin-multi` (one or several `omp.extensions` entries), otherwise `exempt`. An exempt repository passes with the reason printed and no gate run.
- **Sources:** TypeScript files outside `node_modules/`, `dist/` and dot-directories; a `config-bundle` is scanned under `agent/extensions/` and `agent/extensions-last/` only. Files under `test/`, `tests/`, `eval/`, `bench/`, `demo/`, `research/`, `sandbox/` and `*.test.*` / `*.spec.*` files are non-production.
- **Upstream exports:** every `@oh-my-pi/*` value import, `export … from` and literal `import()` in production code must load where that code runs. Production code omp loads must load in the omp binary: the packages bundled into the binary are the ones the module table (`collectBundledPiEntries()` of the installed `@oh-my-pi/pi-coding-agent`) names, and such a package must be imported through a key of that table, so a subpath that only matches a `./*` export fails. A table key the installed package exports only under bun conditions (the `omptype` subpaths) counts when that export resolves. In a `plugin-single` or `plugin-multi`, omp loads the files its plugin loader resolves from the manifest — the `extensions`, `tools`, `hooks` and `commands` entries of `omp` and `pi`, and the same keys under every `features.<name>`, whatever the feature's default — and the files those reach through value imports (`import type` and `export type` do not count). A production file outside that closure, such as one only a `bin` script reaches, runs in its own process, so every `@oh-my-pi` package it imports is checked like any other dependency. If the manifest or the closure cannot be followed — one of those keys that is not a non-empty string or a list of them, an entry that is not a gated source file, an import with a computed specifier, a relative import TypeScript cannot resolve, or an import of a repository file outside the scanned sources — every production file counts as omp-loaded. In a `config-bundle` or `shared-source`, every production file counts as omp-loaded. An `@oh-my-pi` package not checked against the module table must be declared in `package.json`, and the file its own `exports` resolve to must exist. Each named value must be a value export of the module the import runs (the legacy shim for a package root), and each `import type` name an export of the module TypeScript resolves. The same holds for the members production code reads off a module object: a namespace import or `import x = require(…)` read as `ns.name`, `ns["name"]` or `const { name } = ns`, a literal `import()` read through `await`, a `const` binding of it or `.then((m) => …)`, and the names in `Pick<typeof M, …>` (also `typeof import("…")`); a module object passed on as a whole, as in `Promise.all([import(…)])`, is not followed. A bare `Partial<typeof M>` over a host module fails as `partial-host-module`, because it makes every export optional and so compiles after the host removes one; guard a load point with `Partial<Pick<typeof M, names>>` instead, whose names are checked. The same path checks on non-production files are listed apart and do not fail the gate.
- **Host runtime:** the gate then imports the installed `@oh-my-pi/*` modules production code uses and reflects on them, in a process of its own because loading the host installs module resolution hooks for the whole process, so a host whose JavaScript no longer matches the declarations TypeScript checked fails here, not when omp loads the plugin. Each host value name production code imports or reads off a host module object must be an own export of the module the import runs, of the kind production code's TypeScript sees: a class must be a function with an object `prototype`, a function must be callable and not `class` syntax, any other value only has to be present. Each method, getter or setter production code reads off a host class — by property access, string-literal element access or destructuring, through aliases and parameters too — must exist at runtime: a `static` one on the class, any other on its prototype chain, a method as a function and an accessor with a getter or setter. Abstract members, members of a class its declaration file does not export as a value, and members of class expressions are not reflected. A declaration's runtime module is its sibling `.js`, `.mjs` or `.cjs` file, else what the package resolves for the declaration's subpath; a class member whose declaration maps to neither is counted as not reflected. A host module that throws while loading fails every site that reaches it, with the error. These failures belong to the `upstream-exports` stage.
- **Cross-plugin exports:** an import of another `omp-*` package (not the repository's own name) must be declared in `package.json`, resolve inside the repository's `node_modules`, and export every value, type and namespace member it reads, with the same checks as above.
- **Host internals:** three ways of reaching past the host's declared API — `import.meta.resolve("@oh-my-pi/…")`, `Reflect.get` of a literal member the host type does not declare (a host module object's missing export included), and `Object.defineProperty` on a host class prototype (`X.prototype`, `Object.getPrototypeOf(h)`, or a `const` holding either) — must sit in a host boundary module: a `host-*.ts` file, a module a host probe test imports, or a module named after what the reach targets (`interactive-mode.ts` for `InteractiveMode.prototype`, `agent-session.ts` for a hidden `AgentSession` member or the `session/agent-session` module, `pi-utils.ts` for `import.meta.resolve("@oh-my-pi/pi-utils")`). Elsewhere the reach fails as `host-internals-outside-boundary`, naming the module it belongs in. A probe test is a test file named `host-*.test.*` or `host-*.spec.*` that fails when the host stops having what the boundaries reach for; a repository with boundary reaches and no probe test fails each of them as `host-internals-unprobed`.
- **Tool entry:** production code hands the host every tool definition through [tool-entry.ts](#tool-entryts). Each call of the host's `registerTool` — by `ExtensionAPI` type, through a `const` alias or a destructured `{ registerTool }` — must take a direct `omompTool(…)` or `nativeToolIncrement(…)` call whose function is declared in a `tool-entry.ts`; handing the method itself on (as an argument, `.call`, `.bind`) fails. A `customTools` value, written as a property or assigned (`=`, `??=`, `||=`, `&&=`), must be an array literal of `omompTool(…)` calls, and a later `customTools.push`, `unshift` or `splice` may add only those; a `customTools` shorthand fails.
- **Tool description:** for every `omompTool(…)` call in production code whose `name` and `description` the gate can evaluate statically — string literals, templates, `const` values (imports included), `+`, numeric literals, `.trim()`, an array literal's `.join(…)` and numeric element access, reached through spreads, `const` aliases, a getter with one `return` and a builder function with one `return` — the description must pass the same body and index check `omompTool` applies at registration (see [tool-entry.ts](#tool-entryts)); an empty or long body, other text after the body and an index line naming another tool fail as `tool-description`. A description built from data, the host or another runtime source is left to the registration check.
- **Gates by shape:** a plugin's `omp.extensions` entries exist and default-export a function; in a `plugin-multi` or `config-bundle`, no extension imports another extension's directory (shared code goes through `_shared/` or `omomp-shared/`); every gated repository has at least one test file; a chained cast (`x as unknown as T`) in production code carries `// SAFETY: <reason>` on its line or the line above; production code hands the host nodes, never rows: `widget-string-array` fails a `setWidget` call whose content can be an array of strings, and `renderer-rows` fails a renderer whose return type (a promise's value for an async one) can hold an object with a `render` method — a `renderCall` or `renderResult` property or method, the renderer passed to `registerMessageRenderer` or `registerAssistantThinkingRenderer`, a `ctx.ui.custom` factory and a `setWidget` factory. A renderer declared to return `ExtensionRender` fails as well, since that type admits rows; declare `JSXNode | undefined`.
- **Output:** the shape, the installed `@oh-my-pi/*` versions, the source counts with how many production files omp loads, how many host exports and class members were reflected and how many class members had no runtime module, skipped gates with their reason and each failure by stage (`upstream-exports`, `cross-plugin-exports`, `ast-gates`); `--summary <file>` also writes them as JSON. The exit code is 1 when anything fails.

## Tests

- **`bun run check`:** `bun run lint` (`biome check .`) and `bun run typecheck` (`tsc --noEmit`); `bun run format` applies Biome's fixes.
- **`bun run test`:** the fast, deterministic suite: unit tests, the gate fixtures, the harness unit tests and the in-process trace replay. It starts no `omp`, and each test file runs isolated, so a host one file loads does not change how another resolves modules.
- **`bun run verify`:** `bun verify.ts .`.
- **End-to-end suites:** `test/harness-e2e.test.ts`, `test/harness-exempt-e2e.test.ts`, `test/harness-trace-replay-omp.test.ts`, `test/harness-terminal-e2e.test.ts`, `test/harness-discovery-e2e.test.ts`, `test/harness-session-topics-e2e.test.ts`, `test/harness-native-increment-e2e.test.ts` and `test/harness-ui-pty.test.ts` drive a real `omp`, the first one on `PATH`, and load plugins from the checkouts of `omp-config`, `omp-todo-more`, `omp-subagent-more`, `omp-ask-more` and `omp-actual-terminal` beside this one. Each `omp` they start gets its own agent directory and its own daemon, with Spotlight and sleep prevention off (a CI runner refuses the power assertion, and omp warns about it) and with omp's built-in provider discovery disabled: the agent directory's `config.yml` sets `disabledProviders` to every provider id of omp's provider registry. A run therefore does not touch the daemon, settings, model catalogs or Stencil login of the machine it runs on.
- **Quint witnesses on a real `omp`:** `test/harness-trace-replay-omp.test.ts` compiles each `test/fixtures/cache-prefix/*.itf.json` witness into an `omp --mode rpc` run on every wire API that can drive it and checks every request against what the Quint trace says reaches the wire. A remote compaction runs only on `openai-responses`, the one wire with a provider-native compaction; which user messages the compacted history keeps is omp's choice, not the trace's. A branch switch runs only back to the session start. A witness step outside these is refused before `omp` starts, naming the step.
- **Daily against the newest host:** every suite but `test/harness-ui-pty.test.ts` needs no Tern; the `trace-e2e` job of [`upstream-watch.yml`](#workflows) runs them every day. To run them by hand against the installed host packages, whose `omp` is in `node_modules/.bin`:

```sh
PATH="$PWD/node_modules/.bin:$PATH" bun test test/harness-e2e.test.ts test/harness-exempt-e2e.test.ts test/harness-trace-replay-omp.test.ts test/harness-terminal-e2e.test.ts test/harness-discovery-e2e.test.ts test/harness-session-topics-e2e.test.ts test/harness-native-increment-e2e.test.ts
```

- **By hand only:** `test/harness-ui-pty.test.ts` drives `omp` inside Tern and runs in no workflow:

```sh
bun test test/harness-ui-pty.test.ts
```

## release.ts

`release.ts` is the daily release every omomp member runs. Each member's own `.github/workflows/omomp-release.yml` checks this repository out from `main` beside the member and runs it at the member's root. One run first restores the changelog's published sections against their tags (see [Run results](#run-results)). It then promotes the member's `## [Unreleased]` changelog section to a version and bumps every version file. It commits `chore: release X.Y.Z` on `main`. It moves `main`, the tag `vX.Y.Z` and the `release` branch in one atomic push, then creates the GitHub Release `vX.Y.Z` from that section.

### Run results

A run ends in exactly one result:

- **`released`:** the run published a new version as described above.
- **`nothing-to-release`:** after the published-section check below, `## [Unreleased]` has no top-level list item, so the run pushes nothing.
- **`failed`:** the run exits non-zero, pushes no ref, and the log names the reason.

#### Published sections

The tag decides what is published, not a section's position in the file. A merge that crosses a release can drop a pull request's `## [Unreleased]` items into the section the release just wrote. Before backfilling or computing a version, the run compares every `## [X.Y.Z]` section that has a tag `vX.Y.Z` on the remote with the same section of the same changelog path in the tag's commit. A section without a tag, or one the tag's commit does not have (a missing file or section), is skipped and kept as is.

- **Only extra top-level list items:** the section is restored to the tag's text. Each extra item moves to the same `###` category of `## [Unreleased]`, which is created at the end when it is missing. The items then count in this release's version bump and notes.
- **Any other difference:** a tag line changed or removed, an extra line that is not a top-level list item (including a new `###` heading or a continuation line), or a changed heading. The run fails with `failed:`, naming the `## [X.Y.Z]` section, the tag `vX.Y.Z` and the differing lines.

#### Required checks

The release commit cannot carry a passing check when it is pushed, so the `main` ruleset lets the App that pushes it through. The run keeps the rule itself: with `--github-release`, and only when there is something to release, it reads the status checks the ruleset requires on `main` and fails with `failed:` unless each one passed on the commit being released, naming the ones that did not and their state. A repository whose `main` requires no check is released as it is.

### Missing Releases

After the published-section check and before deciding, a run checks the current version `V` of `<package-dir>/package.json`. If the tag `vV` is on the remote but has no GitHub Release, the run backfills the Release from the restored changelog's `## [V]` section. The backfill pushes nothing.

### Version bump

The new version follows the `###` categories that hold top-level items:

- **`### Breaking Changes`:** a major bump at 1.0 and above, a minor bump in 0.x.
- **`### Added`:** a minor bump.
- **Anything else:** a patch bump. Items above any `###` and categories outside the seven standard ones are promoted unchanged.

The section date is the GMT+9 date of the run.

### Member workflow

Each member's `.github/workflows/omomp-release.yml` is a complete job of its own:

```yaml
name: omomp-release

on:
  schedule:
    - cron: "0 17 * * *" # 02:00 GMT+9
  workflow_dispatch:

concurrency:
  group: omomp-release
  cancel-in-progress: false

permissions:
  contents: write

jobs:
  release:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/create-github-app-token@main
        id: app
        with:
          app-id: ${{ secrets.MERGE_QUEUE_APP_ID }}
          private-key: ${{ secrets.MERGE_QUEUE_APP_PRIVATE_KEY }}
          permission-contents: write
      - uses: actions/checkout@main
        with:
          ref: main
          fetch-depth: 0
          path: repository
          token: ${{ steps.app.outputs.token }}
      - uses: actions/checkout@main
        with:
          repository: oh-my-omp/shared
          ref: main
          path: omomp-shared
          persist-credentials: false
      - uses: oven-sh/setup-bun@main
        with:
          bun-version: latest
      - name: Release
        working-directory: repository
        env:
          GH_TOKEN: ${{ github.token }}
        run: bun ../omomp-shared/release.ts --github-release "$GITHUB_REPOSITORY"
```

### Options

| Option | Default | Meaning |
|---|---|---|
| `--package-dir` | `.` | Package root: the directory holding `package.json`, relative to the repository root. Its `package.json` must carry the member declaration `"omomp": {"changelog": "CHANGELOG.md"}`. |
| `--version-files` | empty | Further files that carry the version, relative to the repository root and separated by whitespace. In a `.json` file the version is the top-level `version`. A file named `package-lock.json` also carries `packages[""].version`. In a `.toml` file the version is the top-level `version = "X.Y.Z"` line. Any other extension fails the run. Only the version values change. |
| `--changelog` | empty | Changelog path relative to the repository root. When empty, the run uses `omomp.changelog` from the declaration, resolved against `--package-dir`. When set, the run reads and writes this file instead, but the declaration must still exist. |
| `--remote` | `origin` | The remote the run reads tags from and pushes to. |
| `--github-release` | none | `<owner>/<repo>` whose required checks the run reads and whose GitHub Release it creates or backfills. Without it the run reads no checks and creates no Release. |

### Running it locally

The same logic runs against any git checkout whose `HEAD` is the remote `main`. Run it at the checkout root:

```sh
git clone https://github.com/oh-my-omp/shared /tmp/omomp-shared
RELEASE="bun /tmp/omomp-shared/release.ts"
$RELEASE                                   # package-dir ".", declared changelog
$RELEASE --package-dir agent/extensions/_shared --changelog CHANGELOG.md
$RELEASE --version-files "package-lock.json tern/plugin.toml"
```

The last line of the output is the result: `omomp-release: released X.Y.Z`, `omomp-release: nothing-to-release`, or `omomp-release: failed: <reason>`.

## Checks

### check.ts

`bun check.ts [--root <dir>] [--logs <dir>] [--skip-install] [--upgrade-host] [--report-issue [--issue-repo <owner>/<repo>]] [--scope repo|shared] [--subject <owner>/<repo>]` runs every stage of a repository's check in order, from a checkout of this repository whose own dependencies are installed. Each stage tees its output to `<logs>/<stage>.log`; `--logs` defaults to a fresh directory under `$RUNNER_TEMP`, else the system temp directory. A later stage runs whatever an earlier one did, as long as what it needs is there:

| Stage | Runs | When |
|---|---|---|
| `deps` | `bun deps.ts check <root>` | always |
| `install` | `bun install --frozen-lockfile` | the repository has a `bun.lock` and no `--skip-install` is given |
| `host-freshness` | `bun deps.ts freshness <root>` | the repository has a `bun.lock` and declares an `@oh-my-pi` package, no `--upgrade-host` is given, the run changed code (see [Host freshness](#host-freshness)), dependencies installed |
| `update` | `bun update` of every package `bun deps.ts host <root> --all` lists | `--upgrade-host` is given or `host-freshness` found a package behind npm latest, dependencies installed |
| `typecheck` | `bun run typecheck`, else `bun x tsc --noEmit` | dependencies installed |
| `gate` | `bun deps.ts gate <root> --summary <logs>/gate.json` | dependencies installed, whatever `typecheck` did |
| `lint` | `bun run lint`, else `bun x biome check .` when `biome.json` exists | dependencies installed |
| `test` | `bun run test` | dependencies installed, the repository has a `test` script |
| `verify` | `bun verify.ts <root>` | the repository has an `omomp-shared.json` |

Dependencies count as installed when `install` passed or `--skip-install` was given. A repository without a `bun.lock` — a fork that keeps its upstream's package manager and CI — gets only `deps` and `verify`. Then `report.ts` runs with every stage's outcome (see [Failure reporting](#failure-reporting)): it only prints and writes the step summary, unless `--report-issue` is given, in which case it keeps the tracking issue in `--issue-repo` (default `$GITHUB_REPOSITORY`) under `--scope` (default `repo`). `--subject` names the checked repository in the issue (default `$GITHUB_REPOSITORY`). `check.ts` exits 1 when a stage or the report failed.

### Host freshness

Changed code is checked against the newest host. Before the first stage, `check.ts` reads from git which files the run changed and prints the result as `omomp-check: changes: …`:

- **Pull request** (`GITHUB_EVENT_NAME` is `pull_request` or `pull_request_target`): the files that differ between `HEAD` and its merge base with `origin/$GITHUB_BASE_REF`.
- **Push:** the files that differ between `HEAD~1` and `HEAD`.
- **Outside GitHub Actions:** the files that differ between `HEAD~1` and `HEAD`, plus every path `git status --porcelain` lists (staged, unstaged, untracked, and both sides of a rename).

`host-freshness` is skipped with `no code files changed` only when the file list is complete and one of two things holds. Either every file is Markdown (`*.md`) or lies under `docs/`, or every commit in the range is a `release.ts` commit (`chore: release X.Y.Z`) and nothing is pending in the worktree. Every other case counts as a code change: another event (`schedule`, `workflow_dispatch`), a missing `HEAD~1` (a shallow clone or a first commit), a missing merge base, or an empty list. A checkout therefore needs the history: `fetch-depth: 0` in `actions/checkout`.

When `host-freshness` fails because a package is behind (exit 1), `update` runs right after it, even without `--upgrade-host`. The same run then shows the stale host together with every type, gate, lint and test failure on the newest one. `check.ts` still exits 1, so the repository has to commit the upgraded `bun.lock`. An unreadable registry (exit 3) fails the stage without upgrading. `--upgrade-host` skips the stage because `update` upgrades everything anyway, which is how `upstream-watch.yml` checks repositories nobody changed.

### Workflows

No workflow calls another repository's workflow: each is a complete job that checks this repository out and runs its scripts.

- **`omomp-check.yml` (this repository):** runs on pushes to `main`, on pull requests and on `workflow_dispatch`, one run per ref at a time (a newer pull-request run cancels the older one). It checks this repository out twice: `repository`, with full history for [host freshness](#host-freshness), is what `check.ts` checks, and `omomp-shared`, with its own frozen install, runs `check.ts` and `report.ts`, so a broken install or upgrade of the checked copy does not take the checker down with it. It runs `bun omomp-shared/check.ts --root repository --scope shared`; the `workflow_dispatch` inputs `upgrade_host` and `report_issue` add `--upgrade-host` and `--report-issue --issue-repo oh-my-omp/omp-config`, the latter with a token of the `oh-my-omp-shared-sync` app scoped to `omp-config`. This repository opens no issues of its own.
- **`upstream-watch.yml` (this repository):** runs daily at 18:00 UTC (03:00 GMT+9) and on `workflow_dispatch`. It lists every oh-my-omp repository that is neither archived nor disabled, except `.github`, and checks each in its own matrix job (`fail-fast: false`): the job checks the repository out with an app token scoped to it and with full history, as the repository's own `omomp-check.yml` does, checks this repository out beside it, installs Rust for `omp-sessions`, and runs `check.ts --upgrade-host --report-issue --subject oh-my-omp/<repository>`, so `host-freshness` is skipped there. A repository reports into its own issues as scope `repo`; this repository reports into `oh-my-omp/omp-config` as scope `shared`. It is the daily check of every repository against the newest host release. Its `trace-e2e` job runs this repository's seven [end-to-end suites](#tests) that need no Tern against the newest host: it checks this repository out as `shared` and, with an app token, `omp-config`, `omp-todo-more`, `omp-subagent-more`, `omp-ask-more` and `omp-actual-terminal` beside it; installs `shared` from its frozen `bun.lock` (`install`), updates every package `bun deps.ts host . --all` lists (`update`), puts `shared/node_modules/.bin` first on `PATH` and runs the seven files (`e2e`), each step teeing its output to `<stage>.log`. A second checkout, `omomp-shared`, with its own frozen install, then runs `report.ts --scope trace-e2e --issue-repo oh-my-omp/omp-config --subject oh-my-omp/shared` with those step outcomes.
- **`omomp-check.yml` (every other repository):** a complete job of the repository's own: on pushes and pull requests it checks the repository and this repository's `main` out and runs `bun omomp-shared/check.ts --root repository`. Without `fetch-depth: 0` on the repository's checkout, `host-freshness` cannot see the parent commit and runs on every push and pull request, documentation-only ones included.

### Failure reporting

`report.ts` turns one check run into one tracking issue. It reads each stage's outcome from `OMOMP_STEPS`, a JSON object `{"<stage>": {"outcome": "success|failure|skipped|cancelled"}}` (what `check.ts` passes, and what `${{ toJSON(steps) }}` gives for workflow steps whose ids are stage names), and the stage logs `<logs>/<stage>.log`:

```sh
OMOMP_STEPS='<outcomes>' bun report.ts --root <repository> --logs <dir> --scope repo|shared|trace-e2e --job-status success|failure \
  [--summary <dir>/gate.json] [--issue-repo <owner>/<repo>] [--subject <owner>/<repo>]
```

- **Run:** every failing stage, in the order `deps`, `install`, `host-freshness`, `update`, `check`, `typecheck`, `gate`, `lint`, `test`, `verify`, `e2e`. Each has its error head (the first error line of its log, or the gate summary's first failure), its full list of failures (for `typecheck` and `check` every `error TS` line of the log; for `gate` every failure of the gate summary; for `host-freshness` every `<package> <installed> -> <latest>` and `npm latest unreadable` line, so a newer npm latest is a different failure; otherwise the head) and its log cut to the first 40 and last 80 lines. Heads and failures drop what varies between runs of the same cause: runner paths, durations, hashes, and in `install` and `update` the package a bun download failed for, as in `error: ConnectionRefused downloading tarball <package>` and `error: GET https://registry.npmjs.org/<package> - 503`. A failed job with no failing stage is reported as `setup`.
- **Fingerprint:** the failing stages with their sorted failures and the versions; the log excerpts do not count. A type error and a gate failure in the same run therefore make one fingerprint, and the issue body carries one section per failing stage.
- **Versions:** the `@oh-my-pi/*` versions come from the gate summary, else from `node_modules` when install passed and update passed or was skipped, else from `bun.lock`, else from what `package.json` declares.
- **Issue:** with `--issue-repo` the reporter keeps one open issue per scope in that repository, found by the body marker `<!-- omomp-upstream-check:v1:<scope> -->`. A failure without that issue creates it with the label `omomp:check-issue`, which hands it to an agent through [github-agent-router](https://github.com/mouriya-devops/github-agent-router); the same fingerprint only refreshes the latest-failure time and run link in its body, without a comment; a different fingerprint rewrites the body and adds a comment; a passing run comments with the passing run and closes the issue. Without `--issue-repo` it only prints the summary and writes the step summary.
- **End-to-end runs:** the `trace-e2e` scope in `oh-my-omp/omp-config` belongs to the `trace-e2e` job of [`upstream-watch.yml`](#workflows), which reports every daily run of the seven [end-to-end suites](#tests) that need no Tern. `test/harness-ui-pty.test.ts` reports nowhere.
