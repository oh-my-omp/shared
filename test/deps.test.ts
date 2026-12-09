import { describe, expect, test } from "bun:test";
import {
	dependencyProblems,
	describeHostImportProblem,
	everyHostPackage,
	hostImportProblems,
	hostPackages,
	type Manifest,
	parseManifest,
	shimProblems,
} from "../lib/deps.ts";

function manifest(value: object): Manifest {
	const parsed = parseManifest(JSON.stringify(value));
	if (!parsed.ok) throw new Error("fixture must parse");
	return parsed.manifest;
}

describe("dependencyProblems", () => {
	test("accepts latest, star peers and git specs without a commit", () => {
		const problems = dependencyProblems(
			manifest({
				dependencies: { "@oh-my-pi/omptype": "latest" },
				devDependencies: { "omp-unified-exec": "github:oh-my-omp/omp-unified-exec", other: "https://github.com/o/r.git#release" },
				peerDependencies: { "@oh-my-pi/pi-coding-agent": "*" },
			}),
		);
		expect(problems).toEqual([]);
	});

	test("rejects versions, ranges, commit refs and non-star peers", () => {
		const problems = dependencyProblems(
			manifest({
				dependencies: { a: "1.2.3", b: "^5.0.0" },
				devDependencies: { c: "github:o/r#0123abc", d: "git+https://x/r.git#semver:^1" },
				peerDependencies: { e: ">=0.99.1", f: "latest" },
			}),
		);
		expect(problems.map((p) => (p.kind === "pinned" ? `${p.section}.${p.name}` : p.kind))).toEqual([
			"dependencies.a",
			"dependencies.b",
			"devDependencies.c",
			"devDependencies.d",
			"peerDependencies.e",
			"peerDependencies.f",
		]);
	});

	test("rejects legacy pi and typebox packages even at latest", () => {
		const problems = dependencyProblems(
			manifest({
				devDependencies: {
					"@earendil-works/pi-tui": "latest",
					typebox: "latest",
					"@sinclair/typebox": "latest",
					"typebox-extra": "latest",
				},
				peerDependencies: { "@mariozechner/pi-ai": "*" },
			}),
		);
		expect(problems.filter((p) => p.kind === "legacy").map((p) => (p.kind === "legacy" ? p.name : ""))).toEqual([
			"@earendil-works/pi-tui",
			"typebox",
			"@sinclair/typebox",
			"@mariozechner/pi-ai",
		]);
		expect(problems).toHaveLength(4);
	});
});

test("parseManifest reports non-string specs", () => {
	const parsed = parseManifest(JSON.stringify({ devDependencies: { a: 1 } }));
	expect(parsed.ok).toBe(false);
});

test("hostPackages lists installed @oh-my-pi packages once, without peers", () => {
	expect(
		hostPackages(
			manifest({
				dependencies: { "@oh-my-pi/omptype": "latest" },
				devDependencies: { "@oh-my-pi/pi-tui": "latest", "@oh-my-pi/omptype": "latest", typescript: "latest" },
				peerDependencies: { "@oh-my-pi/pi-ai": "*" },
			}),
		),
	).toEqual(["@oh-my-pi/omptype", "@oh-my-pi/pi-tui"]);
});

test("everyHostPackage adds peers and installed transitive host packages to the upgrade list", () => {
	expect(
		everyHostPackage(
			manifest({
				dependencies: { "@oh-my-pi/omptype": "latest" },
				devDependencies: { "@oh-my-pi/pi-tui": "latest", typescript: "latest" },
				peerDependencies: { "@oh-my-pi/pi-ai": "*" },
			}),
			["@oh-my-pi/pi-catalog", "@oh-my-pi/pi-tui", "left-pad"],
		),
	).toEqual(["@oh-my-pi/omptype", "@oh-my-pi/pi-ai", "@oh-my-pi/pi-catalog", "@oh-my-pi/pi-tui"]);
});

describe("hostImportProblems", () => {
	const imports = [
		{ package: "@oh-my-pi/pi-utils", file: "index.ts", line: 1 },
		{ package: "@oh-my-pi/pi-catalog", file: "src/models.ts", line: 4 },
		{ package: "@oh-my-pi/pi-catalog", file: "src/other.ts", line: 9 },
		{ package: "@oh-my-pi/pi-ai", file: "src/ai.ts", line: 2 },
	];

	test("requires devDependencies for a plugin and reports each package once at its first import", () => {
		const problems = hostImportProblems(
			manifest({
				devDependencies: { "@oh-my-pi/pi-utils": "latest" },
				dependencies: { "@oh-my-pi/pi-ai": "latest" },
				peerDependencies: { "@oh-my-pi/pi-catalog": "*" },
			}),
			imports,
		);
		expect(problems.map((problem) => [problem.import.package, problem.import.file, problem.declaredIn])).toEqual([
			["@oh-my-pi/pi-catalog", "src/models.ts", ["peerDependencies"]],
			["@oh-my-pi/pi-ai", "src/ai.ts", ["dependencies"]],
		]);
		expect(problems.map(describeHostImportProblem)).toEqual([
			"src/models.ts:4 imports @oh-my-pi/pi-catalog, which devDependencies must declare so the type check installs it; it is declared only in peerDependencies",
			"src/ai.ts:2 imports @oh-my-pi/pi-ai, which devDependencies must declare so the type check installs it; it is declared only in dependencies",
		]);
	});

	test("accepts dependencies as well when the package ships a bin that runs apart from omp", () => {
		const problems = hostImportProblems(
			manifest({
				bin: { "omp-playbook": "./src/service/main.ts" },
				dependencies: { "@oh-my-pi/pi-utils": "latest", "@oh-my-pi/pi-ai": "latest" },
			}),
			imports,
		);
		expect(problems.map(describeHostImportProblem)).toEqual([
			"src/models.ts:4 imports @oh-my-pi/pi-catalog, which devDependencies or dependencies must declare so the type check installs it; package.json does not declare it",
		]);
	});

	test("treats an empty bin as no bin", () => {
		expect(hostImportProblems(manifest({ bin: {}, dependencies: { "@oh-my-pi/pi-utils": "latest" } }), imports)[0]?.accepted).toEqual([
			"devDependencies",
		]);
	});
});

test("shimProblems finds host module declarations by line", () => {
	const text = 'declare namespace Bun {}\ndeclare module \x22@oh-my-pi/pi-tui/tools\x22 {\n}\ndeclare module "other" {}\n';
	expect(shimProblems("a.d.ts", text)).toEqual([{ file: "a.d.ts", line: 2, module: "@oh-my-pi/pi-tui/tools" }]);
});
