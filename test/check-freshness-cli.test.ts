import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const CHECK = path.join(import.meta.dir, "..", "check.ts");
const BUN = process.execPath;
const HOST = "@oh-my-pi/pi-utils";
const VERSIONS = ["1.0.0", "1.1.0"] as const;
const RESULT_LINE = /^omomp-check: ([\w-]+): (passed|failed \(exit \d+\)|skipped: .*)$/;
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "omomp-freshness-cli-")));
let directories = 0;

function next(name: string): string {
	return path.join(scratch, `${name}-${++directories}`);
}

function put(root: string, files: Record<string, string>): void {
	for (const [relative, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
		writeFileSync(path.join(root, relative), text);
	}
}

function run(argv: readonly string[], cwd: string, env: Record<string, string | undefined> = process.env): void {
	const ran = Bun.spawnSync([...argv], { cwd, env, stdout: "pipe", stderr: "pipe" });
	if (ran.exitCode !== 0) throw new Error(`${argv.join(" ")} failed: ${ran.stderr.toString()}${ran.stdout.toString()}`);
}

async function spawned(
	argv: readonly string[],
	cwd: string,
	env: Record<string, string>,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
	const child = Bun.spawn([...argv], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { exitCode, stdout, stderr };
}

function git(cwd: string, ...args: string[]): void {
	run(["git", "-c", "user.name=omomp", "-c", "user.email=omomp@example.invalid", "-c", "commit.gpgsign=false", ...args], cwd);
}

function commit(root: string, subject: string, files: Record<string, string>): void {
	put(root, files);
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", subject);
}

const tarballs = new Map<string, { readonly bytes: Uint8Array; readonly integrity: string }>();
for (const version of VERSIONS) {
	const directory = next(`tarball-${version}`);
	put(directory, { "package/package.json": JSON.stringify({ name: HOST, version }) });
	run(["tar", "-czf", "package.tgz", "package"], directory, { ...process.env, COPYFILE_DISABLE: "1" });
	const bytes = new Uint8Array(readFileSync(path.join(directory, "package.tgz")));
	tarballs.set(`${version}.tgz`, { bytes, integrity: `sha512-${new Bun.CryptoHasher("sha512").update(bytes).digest("base64")}` });
}

const registry = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	fetch(request): Response {
		const [prefix = "", ...rest] = decodeURIComponent(new URL(request.url).pathname).slice(1).split("/");
		const name = rest.join("/");
		if (prefix === "broken") return new Response("busy", { status: 503 });
		if (prefix === "tarballs") {
			const tarball = tarballs.get(name);
			return tarball === undefined ? new Response("missing", { status: 404 }) : new Response(tarball.bytes);
		}
		const latest = prefix.replace(/^latest-/, "");
		if (name === `-/package/${HOST}/dist-tags`) return Response.json({ latest });
		if (name !== HOST) return new Response("missing", { status: 404 });
		const published = VERSIONS.filter((version) => Bun.semver.order(version, latest) <= 0);
		return Response.json({
			name: HOST,
			"dist-tags": { latest },
			versions: Object.fromEntries(
				published.map((version) => [
					version,
					{
						name: HOST,
						version,
						dist: { tarball: `${registry.url}tarballs/${version}.tgz`, integrity: tarballs.get(`${version}.tgz`)?.integrity },
					},
				]),
			),
		});
	},
});

afterAll(() => {
	registry.stop(true);
	rmSync(scratch, { recursive: true, force: true });
});

function registryAt(latest: (typeof VERSIONS)[number]): string {
	return `${registry.url}latest-${latest}/`;
}

function environment(npmRegistry: string): Record<string, string> {
	const kept: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && !key.startsWith("GITHUB_") && key !== "RUNNER_TEMP" && key.toUpperCase() !== "NPM_CONFIG_REGISTRY") {
			kept[key] = value;
		}
	}
	return { ...kept, NPM_CONFIG_REGISTRY: npmRegistry, BUN_INSTALL_CACHE_DIR: next("bun-cache") };
}

async function fixture(): Promise<string> {
	const root = next("repository");
	put(root, {
		"package.json": JSON.stringify({
			name: "omp-freshness-fixture",
			version: "0.1.0",
			type: "module",
			scripts: { typecheck: "bun host-version.ts", test: "bun host-version.ts" },
			devDependencies: { [HOST]: "latest" },
		}),
		".gitignore": "node_modules\n",
		"host-version.ts": `console.log(\`host \${(await Bun.file("node_modules/${HOST}/package.json").json()).version}\`);\n`,
		"index.ts": "export {};\n",
		"README.md": "# fixture\n",
	});
	const installed = await spawned([BUN, "install"], root, environment(registryAt("1.0.0")));
	if (installed.exitCode !== 0) throw new Error(`bun install failed: ${installed.stderr}${installed.stdout}`);
	git(root, "init", "-q", "-b", "main");
	commit(root, "feat: initial", {});
	commit(root, "docs: readme", { "README.md": "# fixture\n\nreadme\n" });
	return root;
}

type Checked = {
	readonly exitCode: number;
	readonly lines: readonly string[];
	readonly results: ReadonlyMap<string, string>;
	readonly log: (stage: string) => string;
};

async function check(root: string, npmRegistry: string, ...args: string[]): Promise<Checked> {
	const logs = next("logs");
	const ran = await spawned([BUN, CHECK, "--root", root, "--logs", logs, ...args], root, environment(npmRegistry));
	const lines = ran.stdout.split("\n");
	const results = new Map<string, string>();
	for (const line of lines) {
		const match = RESULT_LINE.exec(line);
		if (match?.[1] !== undefined && match[2] !== undefined) results.set(match[1], match[2]);
	}
	return {
		exitCode: ran.exitCode,
		lines,
		results,
		log: (stage) => {
			try {
				return readFileSync(path.join(logs, `${stage}.log`), "utf8");
			} catch {
				return "";
			}
		},
	};
}

describe("check.ts host-freshness", () => {
	test("fails when changed code runs on a host behind npm latest, upgrades it in the same run and checks the rest on the upgraded host", async () => {
		const root = await fixture();
		commit(root, "feat: change code", { "index.ts": "export const changed = true;\n" });
		const checked = await check(root, registryAt("1.1.0"), "--skip-install");
		expect(checked.exitCode).toBe(1);
		expect(checked.results.get("host-freshness")).toBe("failed (exit 1)");
		expect(checked.log("host-freshness")).toContain(`${HOST} 1.0.0 -> 1.1.0`);
		expect(checked.log("host-freshness")).toContain(`upgrade them with: bun update ${HOST}`);
		expect(checked.results.get("update")).toBe("passed");
		expect(checked.log("typecheck")).toContain("host 1.1.0");
		expect(checked.log("test")).toContain("host 1.1.0");
	}, 60_000);

	test("passes when changed code already runs on npm latest and leaves the host alone", async () => {
		const root = await fixture();
		put(root, { "index.ts": "export const uncommitted = true;\n" });
		const checked = await check(root, registryAt("1.0.0"), "--skip-install");
		expect(checked.results.get("host-freshness")).toBe("passed");
		expect(checked.results.get("update")).toStartWith("skipped: ");
		expect(checked.log("test")).toContain("host 1.0.0");
	}, 60_000);

	test("skips a documentation-only change and a release.ts commit even when the host is behind npm latest", async () => {
		const root = await fixture();
		commit(root, "docs: guide", { "README.md": "# fixture\n\nmore\n", "docs/guide.md": "guide\n" });
		const docs = await check(root, registryAt("1.1.0"), "--skip-install");
		expect(docs.results.get("host-freshness")).toBe("skipped: no code files changed");
		expect(docs.results.get("update")).toStartWith("skipped: ");
		expect(docs.log("test")).toContain("host 1.0.0");
		commit(root, "chore: release 0.2.0", {
			"package.json": readFileSync(path.join(root, "package.json"), "utf8").replace("0.1.0", "0.2.0"),
			"CHANGELOG.md": "## [0.2.0]\n",
		});
		expect((await check(root, registryAt("1.1.0"), "--skip-install")).results.get("host-freshness")).toBe("skipped: no code files changed");
	}, 60_000);

	test("runs in a shallow clone, whose parent commit is unknown, even when the last commit only touched documentation", async () => {
		const root = await fixture();
		commit(root, "docs: guide", { "docs/guide.md": "guide\n" });
		const shallow = next("shallow");
		git(scratch, "clone", "-q", "--depth", "1", `file://${root}`, shallow);
		const checked = await check(shallow, registryAt("1.1.0"));
		expect(checked.lines).toContain(
			"omomp-check: changes: unknown (HEAD~1 is not in this clone (a shallow clone or the first commit)), so code counts as changed",
		);
		expect(checked.results.get("install")).toBe("passed");
		expect(checked.results.get("host-freshness")).toBe("failed (exit 1)");
		expect(checked.results.get("update")).toBe("passed");
		expect(checked.log("test")).toContain("host 1.1.0");
	}, 60_000);

	test("fails without upgrading when the registry cannot say what latest is", async () => {
		const root = await fixture();
		commit(root, "feat: change code", { "index.ts": "export const changed = true;\n" });
		const checked = await check(root, `${registry.url}broken/`, "--skip-install");
		expect(checked.exitCode).toBe(1);
		expect(checked.results.get("host-freshness")).toBe("failed (exit 3)");
		expect(checked.log("host-freshness")).toContain(`${HOST}: npm latest unreadable: HTTP 503`);
		expect(checked.results.get("update")).toStartWith("skipped: ");
		expect(checked.log("test")).toContain("host 1.0.0");
	}, 60_000);

	test("leaves the upgrade to the update stage under --upgrade-host", async () => {
		const root = await fixture();
		commit(root, "feat: change code", { "index.ts": "export const changed = true;\n" });
		const checked = await check(root, registryAt("1.1.0"), "--skip-install", "--upgrade-host");
		expect(checked.results.get("host-freshness")).toBe("skipped: --upgrade-host: the update stage upgrades every @oh-my-pi package");
		expect(checked.results.get("update")).toBe("passed");
		expect(checked.log("test")).toContain("host 1.1.0");
	}, 60_000);
});
