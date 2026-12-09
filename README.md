# shared

Single source of the code that several oh-my-omp repositories copy: each consumer declares the files it uses in `omomp-shared.json`, a push sync opens PRs with the copies, and each repository's check compares them byte for byte.

`deps.ts` is the dependency check every repository's check runs; the root defaults to the current directory.

- **`bun deps.ts check [root]`:** fails on a pinned dependency, a non-`*` peer, a legacy pi or typebox package, a tracked `declare module "@oh-my-pi/…"`, or an `@oh-my-pi/*` package that production code imports (any import, `export … from`, `import x = require(…)`, literal `import()` or `import("…")` type) without declaring it in `devDependencies`, so a fresh install for the type check would miss it. A package with a `bin` runs apart from omp and installs its host packages for real, so it may declare them in `dependencies` instead. Production code is what the [gate](#gate) counts as production; a repository the gate exempts has none.
- **`bun deps.ts host [root]`:** lists the `@oh-my-pi` packages the check upgrades to their newest release before type-checking: the ones `dependencies`, `devDependencies` and `optionalDependencies` declare.
- **`bun deps.ts host [root] --all`:** adds the `peerDependencies` ones and every `@oh-my-pi` package installed under `node_modules/@oh-my-pi/`, so the upgrade also moves the host packages the declared ones pull in.

## tool-entry.ts

`tool-entry.ts` is the registration entry every omomp plugin tool goes through: wrap the tool definition in `omompTool` before handing it to the host, both for `pi.registerTool(omompTool(definition))` and for every element of a new session's `customTools`. The wrapped definition keeps every property of the original, getters included, so a `description` or `parameters` getter is still read when the host reads it; the plugin's `execute` no longer deals with empty values or undeclared keys. `parameters` must be a schema built with `@oh-my-pi/omptype` (its zod-like facade or TypeBox): `omompTool` throws at registration when `parameters` is a plain property holding anything else, and a `parameters` getter is checked on each call instead.

A string field whose value must reach the tool exactly as the model wrote it — terminal input, find-and-replace text — is declared verbatim by wrapping its complete field schema: `chars: verbatim(z.string().optional().describe("…"))` for the zod-like facade, `verbatim(Type.Optional(Type.String({ description: "…" })))` for TypeBox. The declaration changes nothing the model is sent.

The model-visible behaviour:

- **Empty means not passed.** By the declared field type: a string field whose value trims to nothing, `[]` on an array field, `{}` on an object field, and `null` on any field are all the same as omitting the field. A required field given an empty value is refused exactly as if the field were missing. `0`, `false`, enum members, and the text `"[]"`/`"{}"` written on a string field are real values, never empty. Fields nested inside objects behave the same way; an object whose fields all drop out this way counts as empty itself.
- **Verbatim string fields:** only `""` counts as not passed; whitespace-only values reach the tool unchanged.
- **Empty array elements are a refusal (except all-blank string arrays).** An optional string array whose every element trims to nothing (such as `[""]` emitted for a strict-schema `min(1)` array) counts as omitted. Any other empty array element — including a blank string mixed with real elements, a `null` element, or an object element whose fields all drop out — refuses the whole call; the refusal names the field path and the element index. Elements are never silently dropped.
- **Everything else is the host's validation.** Type errors, values outside an enum, and missing required fields are refused with the host's `Validation failed for tool` text; the host's repairs (stringified arrays, double-encoded keys, flattened array paths, enum whitespace, a single value wrapped in an array) apply before the tool runs. Keys the parameters do not declare never reach `execute`.

## Host test helpers

Two files for a consumer's tests, copied like any other shared file:

- **`host-probe.ts`:** `probeMembers(target, { name: kind })` reads each named member of a host object or module with `Reflect.get`, prototype chain included, and returns the members that are not of the expected kind (`function`, `object`, `string`, `number`, `boolean`, or `present` for anything but `undefined`); `describeProbeGaps(owner, gaps)` renders them. A host probe test (`host-*.test.ts`, see [Gate](#gate)) uses it to fail as soon as the host drops or renames what a boundary module reaches for.
- **`host-stub.ts`:** `stubExtensionApi(members)` and `stubExtensionContext(members)` build a full `ExtensionAPI` or `ExtensionContext` of `@oh-my-pi/pi-coding-agent` from just the members a test gives, with no cast: each given member must match the host's own signature, so a host signature change fails the consumer's type check. Reading a required member the test did not give throws `UnstubbedHostMember` naming it; optional members not given read as `undefined`. The stubs list every host member, so a host release that adds or removes one fails the type check here until the stub follows it.

## Gate

`bun deps.ts gate [root] [--summary <file>]` checks a repository against the omp host it installed: run it after `bun install` and the host upgrade, from a checkout of this repository whose own dependencies are installed (it uses this repository's `typescript`).

- **Shape:** the repository's shape comes from what it already declares, with no list kept anywhere: `shared-source` (`package.json` named `omomp-shared` with `src/`), `config-bundle` (`agent/extensions/` with `agent/extensions/_shared/package.json`), `plugin-single` or `plugin-multi` (one or several `omp.extensions` entries), otherwise `exempt`. An exempt repository passes with the reason printed and no gate run.
- **Sources:** TypeScript files outside `node_modules/`, `dist/` and dot-directories; a `config-bundle` is scanned under `agent/extensions/` and `agent/extensions-last/` only. Files under `test/`, `tests/`, `eval/`, `bench/`, `demo/`, `research/`, `sandbox/` and `*.test.*` / `*.spec.*` files are non-production.
- **Upstream exports:** every `@oh-my-pi/*` value import, `export … from` and literal `import()` in production code must load where that code runs. Production code omp loads must load in the omp binary: the packages bundled into the binary are the ones the module table (`collectBundledPiEntries()` of the installed `@oh-my-pi/pi-coding-agent`) names, and such a package must be imported through a key of that table, so a subpath that only matches a `./*` export fails. A table key the installed package exports only under bun conditions (the `omptype` subpaths) counts when that export resolves. In a `plugin-single` or `plugin-multi`, omp loads the files its plugin loader resolves from the manifest — the `extensions`, `tools`, `hooks` and `commands` entries of `omp` and `pi`, and the same keys under every `features.<name>`, whatever the feature's default — and the files those reach through value imports (`import type` and `export type` do not count). A production file outside that closure, such as one only a `bin` script reaches, runs in its own process, so every `@oh-my-pi` package it imports is checked like any other dependency. If the manifest or the closure cannot be followed — one of those keys that is not a non-empty string or a list of them, an entry that is not a gated source file, an import with a computed specifier, a relative import TypeScript cannot resolve, or an import of a repository file outside the scanned sources — every production file counts as omp-loaded. In a `config-bundle` or `shared-source`, every production file counts as omp-loaded. An `@oh-my-pi` package not checked against the module table must be declared in `package.json`, and the file its own `exports` resolve to must exist. Each named value must be a value export of the module the import runs (the legacy shim for a package root), and each `import type` name an export of the module TypeScript resolves. The same holds for the members production code reads off a module object: a namespace import or `import x = require(…)` read as `ns.name`, `ns["name"]` or `const { name } = ns`, a literal `import()` read through `await`, a `const` binding of it or `.then((m) => …)`, and the names in `Pick<typeof M, …>` (also `typeof import("…")`); a module object passed on as a whole, as in `Promise.all([import(…)])`, is not followed. A bare `Partial<typeof M>` over a host module fails as `partial-host-module`, because it makes every export optional and so compiles after the host removes one; guard a load point with `Partial<Pick<typeof M, names>>` instead, whose names are checked. The same path checks on non-production files are listed apart and do not fail the gate.
- **Cross-plugin exports:** an import of another `omp-*` package (not the repository's own name) must be declared in `package.json`, resolve inside the repository's `node_modules`, and export every value, type and namespace member it reads, with the same checks as above.
- **Host internals:** three ways of reaching past the host's declared API — `import.meta.resolve("@oh-my-pi/…")`, `Reflect.get` of a literal member the host type does not declare (a host module object's missing export included), and `Object.defineProperty` on a host class prototype (`X.prototype`, `Object.getPrototypeOf(h)`, or a `const` holding either) — must sit in a boundary module that a host probe test imports. A probe test is a test file named `host-*.test.*` or `host-*.spec.*`; it imports the boundary and fails when the host stops having what the boundary reaches for. Outside a module a probe imports, such a reach fails as `host-internals-outside-boundary`, or as `host-internals-unprobed` in a `host-*.ts` module no probe imports.
- **Tool entry:** production code hands the host every tool definition through [tool-entry.ts](#tool-entryts). Each call of the host's `registerTool` — by `ExtensionAPI` type, through a `const` alias or a destructured `{ registerTool }` — must take a direct `omompTool(…)` call whose `omompTool` is declared in a `tool-entry.ts`; handing the method itself on (as an argument, `.call`, `.bind`) fails. A `customTools` value, written as a property or assigned (`=`, `??=`, `||=`, `&&=`), must be an array literal of such calls, and a later `customTools.push`, `unshift` or `splice` may add only such calls; a `customTools` shorthand fails.
- **Gates by shape:** a plugin's `omp.extensions` entries exist and default-export a function; in a `plugin-multi` or `config-bundle`, no extension imports another extension's directory (shared code goes through `_shared/` or `omomp-shared/`); every gated repository has at least one test file; a chained cast (`x as unknown as T`) in production code carries `// SAFETY: <reason>` on its line or the line above; production code hands the host nodes, never rows: `widget-string-array` fails a `setWidget` call whose content can be an array of strings, and `renderer-rows` fails a renderer whose return type (a promise's value for an async one) can hold an object with a `render` method — a `renderCall` or `renderResult` property or method, the renderer passed to `registerMessageRenderer` or `registerAssistantThinkingRenderer`, a `ctx.ui.custom` factory and a `setWidget` factory. A renderer declared to return `ExtensionRender` fails as well, since that type admits rows; declare `JSXNode | undefined`.
- **Output:** the shape, the installed `@oh-my-pi/*` versions, the source counts with how many production files omp loads, skipped gates with their reason and each failure by stage (`upstream-exports`, `cross-plugin-exports`, `ast-gates`); `--summary <file>` also writes them as JSON. The exit code is 1 when anything fails.

## Tests

- **`bun run check`:** `bun run lint` (`biome check .`) and `bun run typecheck` (`tsc --noEmit`); `bun run format` applies Biome's fixes.
- **`bun run test`:** the fast, deterministic suite: unit tests, the gate fixtures, the harness unit tests and the in-process trace replay. It starts no `omp`.
- **`bun run verify`:** `bun verify.ts .`.
- **End-to-end suites:** `test/harness-e2e.test.ts`, `test/harness-exempt-e2e.test.ts`, `test/harness-ui-pty.test.ts` and `test/harness-trace-replay-omp.test.ts` drive a real `omp` and are run by hand only, never by a script or a workflow. They need `omp` on `PATH` and checkouts of `omp-config`, `omp-todo-more`, `omp-subagent-more`, `omp-ask-more` and `omp-actual-terminal` beside this one:

```sh
bun test test/harness-e2e.test.ts test/harness-exempt-e2e.test.ts test/harness-ui-pty.test.ts test/harness-trace-replay-omp.test.ts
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
      - uses: actions/checkout@main
        with:
          ref: main
          fetch-depth: 0
          path: repository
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
| `--github-release` | none | `<owner>/<repo>` whose GitHub Release the run creates or backfills. Without it the run creates no Release. |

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

Each repository's own `.github/workflows/omomp-check.yml` runs on pushes to `main`, on pull requests and once a day. It checks this repository out from `main` and runs `bun deps.ts check <root>`; repositories on bun then run `bun install --frozen-lockfile`, `bun update` of the packages `bun deps.ts host <root>` lists, `bun run check` and `bun run test`; every repository ends with `bun verify.ts <root>`, which compares each file declared in `omomp-shared.json` with the same file under `src/` byte for byte. A fork that keeps its upstream's package manager and CI (omp-actual-terminal) runs only `deps.ts check` and `verify.ts`.

This repository's own `omomp-check.yml` runs the same stages on itself, minus `verify.ts`, plus `bun deps.ts gate`. It checks the repository out twice: `repository` is what the stages check, and `omomp-shared`, with its own frozen install, runs the checker and the reporter, so a broken `bun install` or `bun update` of the checked repository does not take the reporter down with it.

### Failure reporting

`report.ts` turns one check run into one tracking issue. Each stage step has an id (`deps`, `install`, `update`, `check`, `test`, `gate`, `verify`) and tees its output to `<logs>/<id>.log`; a last step with `if: always() && !cancelled()` runs:

```sh
OMOMP_STEPS='${{ toJSON(steps) }}' bun omomp-shared/report.ts --root repository --logs "$RUNNER_TEMP/omomp-check" \
  --summary "$RUNNER_TEMP/omomp-check/gate.json" --scope repo|shared --job-status ${{ job.status }} [--issue-repo <owner>/<repo>]
```

- **Run:** the first failing stage in the order above, its error head (the first error line of its log, or the gate summary's first failure, without what varies between runs of the same cause: runner paths, durations, hashes, and in `install` and `update` the package a bun download failed for, as in `error: ConnectionRefused downloading tarball <package>` and `error: GET https://registry.npmjs.org/<package> - 503`) and its log cut to the first 40 and last 80 lines. A failed job with no failing stage is reported as `setup`.
- **Versions:** the `@oh-my-pi/*` versions come from the gate summary, else from `node_modules` when install and update passed, else from `bun.lock`, else from what `package.json` declares.
- **Issue:** with `--issue-repo` the reporter keeps one open issue per scope in that repository, found by the body marker `<!-- omomp-upstream-check:v1:<scope> -->`. A failure without that issue creates it; the same failure (same stage, error head and versions) only refreshes the latest-failure time and run link in its body, without a comment; a different failure rewrites it and adds a comment; a passing run comments with the passing run and closes it. Without `--issue-repo` it only prints the summary and writes the step summary. A repository reports into its own issues as scope `repo` with `${{ github.token }}` and `issues: write`; this repository opens no issues of its own and reports into `oh-my-omp/omp-config` as scope `shared` with the `oh-my-omp-shared-sync` app token.
- **Events:** only `schedule`, and `workflow_dispatch` with `report_issue` set, run the issue-writing step (and here, the app token step); `push` and `pull_request` run the summary-only step.
