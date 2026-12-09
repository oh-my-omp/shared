import { describe, expect, test } from "bun:test";
import { describeProbeGaps, probeMembers } from "../src/host-probe.ts";

class Base {
	inherited(): number {
		return 1;
	}
}

class Probed extends Base {
	readonly label = "probed";
	readonly count = 0;
	readonly nothing = null;
	readonly flag = false;
}

describe("probeMembers", () => {
	test("finds members along the prototype chain by kind and reports each gap with what it found", () => {
		const gaps = probeMembers(new Probed(), {
			inherited: "function",
			label: "string",
			count: "number",
			flag: "boolean",
			nothing: "object",
			missing: "present",
			renamed: "function",
		});
		expect(gaps).toEqual([
			{ member: "nothing", expected: "object", found: "null" },
			{ member: "missing", expected: "present", found: "undefined" },
			{ member: "renamed", expected: "function", found: "undefined" },
		]);
		expect(describeProbeGaps("Probed", gaps)).toBe(
			[
				"Probed.nothing: expected object, found null",
				"Probed.missing: expected present, found undefined",
				"Probed.renamed: expected function, found undefined",
			].join("\n"),
		);
	});

	test("counts a falsy value as present", () => {
		expect(probeMembers(new Probed(), { count: "present", flag: "present", nothing: "present" })).toEqual([]);
	});
});
