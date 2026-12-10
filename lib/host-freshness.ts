import { z } from "@oh-my-pi/omptype/zod";
import type { HostPackage } from "./gate/model.ts";

export const DEFAULT_REGISTRY = "https://registry.npmjs.org";
export const FRESHNESS_EXIT = { current: 0, behind: 1, unreadable: 3 } as const;
export const FINDING_LINE = /^@oh-my-pi\/\S+ \S+ -> \S+$|^@oh-my-pi\/[^\s:]+: npm latest unreadable: /;

const RELEASE_SUBJECT = /^chore: release \d+\.\d+\.\d+\S*$/;
const DIST_TAGS = z.object({ latest: z.string() });
const LOOKUP_TIMEOUT_MS = 15_000;

export type ChangeSource =
	| { readonly kind: "pull-request"; readonly base: string }
	| { readonly kind: "push" }
	| { readonly kind: "local" }
	| { readonly kind: "other-event"; readonly event: string };

export type ChangeSet =
	| {
			readonly kind: "listed";
			readonly source: ChangeSource["kind"];
			readonly files: readonly string[];
			readonly release: boolean;
	  }
	| { readonly kind: "unknown"; readonly reason: string };

export type LatestLookup = { readonly kind: "found"; readonly version: string } | { readonly kind: "unreadable"; readonly reason: string };

export type Finding =
	| { readonly kind: "behind"; readonly name: string; readonly installed: string; readonly latest: string }
	| { readonly kind: "unreadable"; readonly name: string; readonly reason: string };

export type FetchLatest = (url: string, init: RequestInit) => Promise<Response>;

type Git = { readonly ok: true; readonly out: string } | { readonly ok: false };

export function changeSource(env: Readonly<Record<string, string | undefined>>): ChangeSource {
	if (env.GITHUB_ACTIONS !== "true") return { kind: "local" };
	const event = env.GITHUB_EVENT_NAME ?? "";
	const base = env.GITHUB_BASE_REF ?? "";
	if ((event === "pull_request" || event === "pull_request_target") && base !== "") return { kind: "pull-request", base };
	if (event === "push") return { kind: "push" };
	return { kind: "other-event", event: event === "" ? "unnamed" : event };
}

function git(root: string, ...args: string[]): Git {
	const ran = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
	return ran.exitCode === 0 ? { ok: true, out: ran.stdout.toString() } : { ok: false };
}

function unknown(reason: string): ChangeSet {
	return { kind: "unknown", reason };
}

function committedSince(root: string, from: string, source: ChangeSource["kind"]): ChangeSet {
	const files = git(root, "diff", "--name-only", "--no-renames", from, "HEAD");
	const subjects = git(root, "log", "--format=%s", `${from}..HEAD`);
	if (!files.ok || !subjects.ok) return unknown(`git could not compare ${from} with HEAD`);
	const messages = subjects.out.split("\n").filter((subject) => subject !== "");
	return {
		kind: "listed",
		source,
		files: files.out.split("\n").filter((file) => file !== ""),
		release: messages.length > 0 && messages.every((subject) => RELEASE_SUBJECT.test(subject)),
	};
}

function porcelainPaths(text: string): string[] {
	const entries = text.split("\0");
	const paths: string[] = [];
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index] ?? "";
		if (entry.length < 4) continue;
		paths.push(entry.slice(3));
		if (entry[0] === "R" || entry[0] === "C") paths.push(entries[++index] ?? "");
	}
	return paths.filter((file) => file !== "");
}

export function readChangeSet(root: string, source: ChangeSource): ChangeSet {
	switch (source.kind) {
		case "other-event":
			return unknown(`a ${source.event} run names no commits to compare`);
		case "pull-request": {
			const base = git(root, "merge-base", `origin/${source.base}`, "HEAD");
			if (!base.ok) return unknown(`origin/${source.base} has no merge base with HEAD in this clone`);
			return committedSince(root, base.out.trim(), source.kind);
		}
		case "push":
		case "local": {
			if (!git(root, "rev-parse", "--verify", "--quiet", "HEAD~1^{commit}").ok) {
				return unknown("HEAD~1 is not in this clone (a shallow clone or the first commit)");
			}
			const last = committedSince(root, "HEAD~1", source.kind);
			if (source.kind === "push" || last.kind === "unknown") return last;
			const status = git(root, "status", "--porcelain=v1", "-z", "--untracked-files=all");
			if (!status.ok) return unknown("git status failed");
			const pending = porcelainPaths(status.out);
			return {
				kind: "listed",
				source: source.kind,
				files: [...new Set([...last.files, ...pending])].sort(),
				release: last.release && pending.length === 0,
			};
		}
	}
}

export function codeChanged(changes: ChangeSet): boolean {
	if (changes.kind === "unknown") return true;
	if (changes.release) return false;
	return changes.files.length === 0 || !changes.files.every((file) => file.endsWith(".md") || file.startsWith("docs/"));
}

export function describeChanges(changes: ChangeSet): string {
	if (changes.kind === "unknown") return `unknown (${changes.reason}), so code counts as changed`;
	const kind = changes.release ? "a release commit" : codeChanged(changes) ? "code changed" : "documentation only";
	return `${changes.files.length} file(s) from the ${changes.source} change set: ${kind}`;
}

export async function lookupLatest(registry: string, name: string, fetchLatest: FetchLatest = fetch): Promise<LatestLookup> {
	let response: Response;
	try {
		response = await fetchLatest(`${registry.replace(/\/+$/, "")}/-/package/${name}/dist-tags`, {
			signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
		});
	} catch (error) {
		return { kind: "unreadable", reason: error instanceof Error ? error.message : String(error) };
	}
	if (!response.ok) return { kind: "unreadable", reason: `HTTP ${response.status}` };
	const tags = DIST_TAGS.safeParse(await response.json().catch(() => undefined));
	return tags.success ? { kind: "found", version: tags.data.latest } : { kind: "unreadable", reason: "no latest dist-tag" };
}

export async function checkFreshness(
	installed: readonly HostPackage[],
	latestOf: (name: string) => Promise<LatestLookup>,
): Promise<Finding[]> {
	const looked = await Promise.all(installed.map(async (host) => ({ host, latest: await latestOf(host.name) })));
	return looked.flatMap(({ host, latest }): Finding[] =>
		latest.kind === "unreadable"
			? [{ kind: "unreadable", name: host.name, reason: latest.reason }]
			: Bun.semver.order(host.version, latest.version) < 0
				? [{ kind: "behind", name: host.name, installed: host.version, latest: latest.version }]
				: [],
	);
}

export function freshnessExit(findings: readonly Finding[]): number {
	if (findings.some((finding) => finding.kind === "behind")) return FRESHNESS_EXIT.behind;
	return findings.length > 0 ? FRESHNESS_EXIT.unreadable : FRESHNESS_EXIT.current;
}

function findingLine(finding: Finding): string {
	switch (finding.kind) {
		case "behind":
			return `${finding.name} ${finding.installed} -> ${finding.latest}`;
		case "unreadable":
			return `${finding.name}: npm latest unreadable: ${finding.reason}`;
	}
}

export function renderFreshness(root: string, registry: string, checked: number, findings: readonly Finding[]): string[] {
	if (findings.length === 0) return [`${root}: all ${checked} installed @oh-my-pi packages are at their npm latest (${registry})`];
	const behind = findings.flatMap((finding) => (finding.kind === "behind" ? [finding.name] : []));
	return [
		`${root}: host-freshness failed: ${behind.length} of ${checked} installed @oh-my-pi packages behind npm latest, ${findings.length - behind.length} unreadable (${registry})`,
		...findings.map((finding) => `  ${findingLine(finding)}`),
		...(behind.length > 0 ? [`upgrade them with: bun update ${behind.join(" ")}`] : []),
	];
}
