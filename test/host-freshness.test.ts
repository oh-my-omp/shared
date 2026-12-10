import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	type ChangeSet,
	changeSource,
	checkFreshness,
	codeChanged,
	type FetchLatest,
	FINDING_LINE,
	FRESHNESS_EXIT,
	freshnessExit,
	type LatestLookup,
	lookupLatest,
	readChangeSet,
	renderFreshness,
} from "../lib/host-freshness.ts";

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "omomp-host-freshness-")));
let repositories = 0;

afterAll(() => {
	rmSync(scratch, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
	const ran = Bun.spawnSync(
		["git", "-C", cwd, "-c", "user.name=omomp", "-c", "user.email=omomp@example.invalid", "-c", "commit.gpgsign=false", ...args],
		{ stdout: "pipe", stderr: "pipe" },
	);
	if (ran.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${ran.stderr.toString()}`);
	return ran.stdout.toString().trim();
}

function put(root: string, files: Record<string, string>): void {
	for (const [relative, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
		writeFileSync(path.join(root, relative), text);
	}
}

function commit(root: string, subject: string, files: Record<string, string>): void {
	put(root, files);
	git(root, "add", "-A");
	git(root, "commit", "-q", "--allow-empty", "-m", subject);
}

function repository(...commits: readonly (readonly [string, Record<string, string>])[]): string {
	const root = path.join(scratch, `repository-${++repositories}`);
	mkdirSync(root);
	git(root, "init", "-q", "-b", "main");
	for (const [subject, files] of commits) commit(root, subject, files);
	return root;
}

const INITIAL = ["feat: initial", { "index.ts": "export {};\n", "README.md": "# fixture\n", "package.json": "{}\n" }] as const;

describe("changeSource", () => {
	test("reads a pull request from its base ref, a push as push, any other Actions event as other, and everything outside Actions as local", () => {
		expect(changeSource({ GITHUB_EVENT_NAME: "push" })).toEqual({ kind: "local" });
		expect(changeSource({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main" })).toEqual({
			kind: "pull-request",
			base: "main",
		});
		expect(changeSource({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request_target", GITHUB_BASE_REF: "release" })).toEqual({
			kind: "pull-request",
			base: "release",
		});
		expect(changeSource({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_BASE_REF: "" })).toEqual({ kind: "push" });
		expect(changeSource({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "" })).toEqual({
			kind: "other-event",
			event: "pull_request",
		});
		expect(changeSource({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "schedule" })).toEqual({ kind: "other-event", event: "schedule" });
	});
});

describe("readChangeSet", () => {
	test("a push compares only HEAD~1 with HEAD: Markdown anywhere and everything under docs/ is documentation, anything else is code", () => {
		const root = repository(
			INITIAL,
			["feat: code", { "index.ts": "export const x = 1;\n" }],
			[
				"docs: guide",
				{ "README.md": "# fixture 2\n", "lib/NOTES.md": "notes\n", "docs/guide.txt": "guide\n", "docs/example.ts": "export {};\n" },
			],
		);
		const docs = readChangeSet(root, { kind: "push" });
		expect(docs).toEqual({
			kind: "listed",
			source: "push",
			files: ["README.md", "docs/example.ts", "docs/guide.txt", "lib/NOTES.md"],
			release: false,
		});
		expect(codeChanged(docs)).toBe(false);
		commit(root, "fix: code", { "src/a.ts": "export {};\n", "CHANGELOG.md": "x\n" });
		expect(codeChanged(readChangeSet(root, { kind: "push" }))).toBe(true);
		commit(root, "chore: nothing", {});
		const empty = readChangeSet(root, { kind: "push" });
		expect(empty).toMatchObject({ kind: "listed", files: [] });
		expect(codeChanged(empty)).toBe(true);
	});

	test("a release.ts commit skips even though it changes package.json, and only a subject of the release form counts", () => {
		const release = repository(INITIAL, [
			"chore: release 1.2.3",
			{ "package.json": '{"version":"1.2.3"}\n', "CHANGELOG.md": "## [1.2.3]\n" },
		]);
		const changes = readChangeSet(release, { kind: "push" });
		expect(changes).toMatchObject({ kind: "listed", release: true });
		expect(codeChanged(changes)).toBe(false);
		const lookalike = repository(INITIAL, ["chore: release notes", { "package.json": '{"version":"1.2.3"}\n' }]);
		expect(codeChanged(readChangeSet(lookalike, { kind: "push" }))).toBe(true);
	});

	test("a local run adds the worktree's staged, unstaged, untracked and renamed-away paths to the last commit", () => {
		const root = repository(INITIAL, ["docs: readme", { "README.md": "# docs\n" }]);
		expect(codeChanged(readChangeSet(root, { kind: "local" }))).toBe(false);
		put(root, { "docs/new.md": "new\n" });
		expect(readChangeSet(root, { kind: "local" })).toEqual({
			kind: "listed",
			source: "local",
			files: ["README.md", "docs/new.md"],
			release: false,
		});
		git(root, "mv", "index.ts", "docs/index.ts");
		const renamed = readChangeSet(root, { kind: "local" });
		expect(renamed).toMatchObject({ files: ["README.md", "docs/index.ts", "docs/new.md", "index.ts"] });
		expect(codeChanged(renamed)).toBe(true);
		const released = repository(INITIAL, ["chore: release 2.0.0", { "CHANGELOG.md": "## [2.0.0]\n" }]);
		expect(codeChanged(readChangeSet(released, { kind: "local" }))).toBe(false);
		put(released, { "index.ts": "export const edited = true;\n" });
		expect(readChangeSet(released, { kind: "local" })).toMatchObject({ files: ["CHANGELOG.md", "index.ts"], release: false });
	});

	test("a pull request compares HEAD with its merge base, so base commits after the fork point do not count and earlier branch commits do", () => {
		const origin = repository(INITIAL);
		git(origin, "branch", "docs-only");
		git(origin, "branch", "mixed");
		git(origin, "checkout", "-q", "docs-only");
		commit(origin, "docs: readme", { "README.md": "# pr\n" });
		git(origin, "checkout", "-q", "mixed");
		commit(origin, "feat: code", { "feature.ts": "export {};\n" });
		commit(origin, "docs: readme", { "README.md": "# mixed\n" });
		git(origin, "checkout", "-q", "main");
		commit(origin, "feat: base moved on", { "index.ts": "export const later = 1;\n" });
		const clone = path.join(scratch, "pull-request-clone");
		git(scratch, "clone", "-q", origin, clone);
		git(clone, "checkout", "-q", "docs-only");
		const docs = readChangeSet(clone, { kind: "pull-request", base: "main" });
		expect(docs).toEqual({ kind: "listed", source: "pull-request", files: ["README.md"], release: false });
		expect(codeChanged(docs)).toBe(false);
		git(clone, "checkout", "-q", "mixed");
		expect(readChangeSet(clone, { kind: "pull-request", base: "main" })).toMatchObject({ files: ["README.md", "feature.ts"] });
		expect(readChangeSet(clone, { kind: "push" })).toMatchObject({ files: ["README.md"] });
		const missing = readChangeSet(clone, { kind: "pull-request", base: "gone" });
		expect(missing.kind).toBe("unknown");
		expect(codeChanged(missing)).toBe(true);
	});

	test("treats a shallow clone, a first commit and an event with no commits to compare as a code change", () => {
		const root = repository(INITIAL, ["docs: readme", { "README.md": "# docs\n" }]);
		const shallow = path.join(scratch, "shallow-clone");
		git(scratch, "clone", "-q", "--depth", "1", `file://${root}`, shallow);
		const unknowns: ChangeSet[] = [
			readChangeSet(shallow, { kind: "push" }),
			readChangeSet(shallow, { kind: "local" }),
			readChangeSet(repository(INITIAL), { kind: "push" }),
			readChangeSet(root, { kind: "other-event", event: "schedule" }),
		];
		for (const changes of unknowns) {
			expect(changes.kind).toBe("unknown");
			expect(codeChanged(changes)).toBe(true);
		}
		expect(codeChanged(readChangeSet(root, { kind: "push" }))).toBe(false);
	});
});

describe("lookupLatest", () => {
	function respond(response: () => Response): { readonly urls: string[]; readonly fetch: FetchLatest } {
		const urls: string[] = [];
		return {
			urls,
			fetch: async (url) => {
				urls.push(url);
				return response();
			},
		};
	}

	test("reads the latest dist-tag from <registry>/-/package/<name>/dist-tags", async () => {
		const registry = respond(() => Response.json({ latest: "19.4.11", canary: "19.4.12-canary.1" }));
		expect(await lookupLatest("https://registry.example/", "@oh-my-pi/pi-utils", registry.fetch)).toEqual({
			kind: "found",
			version: "19.4.11",
		});
		expect(registry.urls).toEqual(["https://registry.example/-/package/@oh-my-pi/pi-utils/dist-tags"]);
	});

	test("reports an HTTP error, a network error and a body without a latest tag as unreadable", async () => {
		const lookups: LatestLookup[] = [
			await lookupLatest("https://r", "@oh-my-pi/x", respond(() => new Response("Unauthorized", { status: 401 })).fetch),
			await lookupLatest("https://r", "@oh-my-pi/x", respond(() => new Response("busy", { status: 503 })).fetch),
			await lookupLatest("https://r", "@oh-my-pi/x", async () => {
				throw new Error("ECONNREFUSED");
			}),
			await lookupLatest("https://r", "@oh-my-pi/x", respond(() => Response.json({ canary: "1.0.0-canary.1" })).fetch),
			await lookupLatest("https://r", "@oh-my-pi/x", respond(() => new Response("<html>")).fetch),
		];
		expect(lookups).toEqual([
			{ kind: "unreadable", reason: "HTTP 401" },
			{ kind: "unreadable", reason: "HTTP 503" },
			{ kind: "unreadable", reason: "ECONNREFUSED" },
			{ kind: "unreadable", reason: "no latest dist-tag" },
			{ kind: "unreadable", reason: "no latest dist-tag" },
		]);
	});
});

describe("checkFreshness", () => {
	const installed = [
		{ name: "@oh-my-pi/omptype", version: "19.5.0" },
		{ name: "@oh-my-pi/pi-ai", version: "19.4.11" },
		{ name: "@oh-my-pi/pi-tui", version: "19.4.11-canary.1" },
		{ name: "@oh-my-pi/pi-utils", version: "19.4.10" },
	];
	const latest = (overrides: Record<string, LatestLookup>) => async (name: string) =>
		overrides[name] ?? ({ kind: "found", version: "19.4.11" } satisfies LatestLookup);

	test("flags every package below its npm latest, a prerelease of latest included, and lists the upgrade command", async () => {
		const findings = await checkFreshness(installed, latest({}));
		expect(findings).toEqual([
			{ kind: "behind", name: "@oh-my-pi/pi-tui", installed: "19.4.11-canary.1", latest: "19.4.11" },
			{ kind: "behind", name: "@oh-my-pi/pi-utils", installed: "19.4.10", latest: "19.4.11" },
		]);
		expect(freshnessExit(findings)).toBe(FRESHNESS_EXIT.behind);
		const lines = renderFreshness("/repo", "https://registry.npmjs.org", installed.length, findings);
		expect(lines.map((line) => line.trim()).filter((line) => FINDING_LINE.test(line))).toEqual([
			"@oh-my-pi/pi-tui 19.4.11-canary.1 -> 19.4.11",
			"@oh-my-pi/pi-utils 19.4.10 -> 19.4.11",
		]);
		expect(lines).toContain("upgrade them with: bun update @oh-my-pi/pi-tui @oh-my-pi/pi-utils");
	});

	test("fails as unreadable when a lookup fails and nothing is behind, and as behind when both happen", async () => {
		const unreadable = { kind: "unreadable", reason: "HTTP 503" } as const;
		const current = installed.filter((host) => host.name === "@oh-my-pi/omptype" || host.name === "@oh-my-pi/pi-ai");
		const onlyUnreadable = await checkFreshness(current, latest({ "@oh-my-pi/pi-ai": unreadable }));
		expect(onlyUnreadable).toEqual([{ kind: "unreadable", name: "@oh-my-pi/pi-ai", reason: "HTTP 503" }]);
		expect(freshnessExit(onlyUnreadable)).toBe(FRESHNESS_EXIT.unreadable);
		const lines = renderFreshness("/repo", "https://r", current.length, onlyUnreadable);
		expect(lines.map((line) => line.trim()).filter((line) => FINDING_LINE.test(line))).toEqual([
			"@oh-my-pi/pi-ai: npm latest unreadable: HTTP 503",
		]);
		expect(lines.some((line) => line.includes("bun update"))).toBe(false);
		expect(freshnessExit(await checkFreshness(installed, latest({ "@oh-my-pi/pi-ai": unreadable })))).toBe(FRESHNESS_EXIT.behind);
		const none = await checkFreshness(current, latest({}));
		expect(none).toEqual([]);
		expect(freshnessExit(none)).toBe(FRESHNESS_EXIT.current);
		expect(renderFreshness("/repo", "https://r", current.length, none).filter((line) => FINDING_LINE.test(line.trim()))).toEqual([]);
	});
});
