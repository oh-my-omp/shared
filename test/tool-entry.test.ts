import { describe, expect, test } from "bun:test";
import { Type } from "@oh-my-pi/omptype/typebox";
import { z } from "@oh-my-pi/omptype/zod";
import { descriptionProblems, omompTool, TOPIC_INDEX_HEADER, verbatim } from "../src/tool-entry.ts";

interface CapturedCall {
	params: unknown;
	rest: unknown[];
}

function zodTool() {
	return z.object({
		op: z.enum(["run", "stop"]).describe("operation"),
		mode: z.enum(["trash", "permanent"]).optional().describe("deletion mode"),
		note: z.string().optional().describe("free text note"),
		id: z.string().min(1).optional().describe("identifier"),
		code: z
			.string()
			.regex(/^[a-z]+$/)
			.optional()
			.describe("lowercase code"),
		minutes: z.number().positive().optional().describe("positive minutes"),
		items: z.array(z.string()).optional().describe("item list"),
		chars: verbatim(z.string().optional().describe("verbatim input")),
		count: z.number().optional().describe("count"),
		flag: z.boolean().optional().describe("switch"),
		filter: z
			.object({
				inner: z.string().optional().describe("nested text"),
				deep: z
					.object({ leaf: z.string().optional().describe("deep leaf") })
					.optional()
					.describe("nested object"),
			})
			.optional()
			.describe("filter group"),
		rows: z
			.array(z.object({ cell: z.string().optional().describe("cell text") }))
			.optional()
			.describe("object rows"),
	});
}

function typeboxTool() {
	return Type.Object({
		op: Type.Enum(["run", "stop"], { description: "operation" }),
		mode: Type.Optional(Type.Enum(["trash", "permanent"], { description: "deletion mode" })),
		note: Type.Optional(Type.String({ description: "free text note" })),
		id: Type.Optional(Type.String({ minLength: 1, description: "identifier" })),
		code: Type.Optional(Type.String({ pattern: "^[a-z]+$", description: "lowercase code" })),
		minutes: Type.Optional(Type.Number({ minimum: 1, description: "positive minutes" })),
		items: Type.Optional(Type.Array(Type.String(), { description: "item list" })),
		chars: verbatim(Type.Optional(Type.String({ description: "verbatim input" }))),
		count: Type.Optional(Type.Number({ description: "count" })),
		flag: Type.Optional(Type.Boolean({ description: "switch" })),
		filter: Type.Optional(
			Type.Object(
				{
					inner: Type.Optional(Type.String({ description: "nested text" })),
					deep: Type.Optional(
						Type.Object({ leaf: Type.Optional(Type.String({ description: "deep leaf" })) }, { description: "nested object" }),
					),
				},
				{ description: "filter group" },
			),
		),
		rows: Type.Optional(
			Type.Array(Type.Object({ cell: Type.Optional(Type.String({ description: "cell text" })) }), { description: "object rows" }),
		),
	});
}

function makeTool(parameters: unknown) {
	const calls: CapturedCall[] = [];
	const definition = omompTool({
		name: "probe",
		label: "probe",
		description: "probe tool",
		parameters,
		execute(_toolCallId: string, params: unknown, ...rest: unknown[]) {
			calls.push({ params, rest });
			return Promise.resolve({ content: [{ type: "text", text: "ok" }] });
		},
	});
	return { definition, calls };
}

type ExecutableDefinition = { execute: (toolCallId: string, params: unknown, ...rest: unknown[]) => unknown };

async function executeWith(definition: ExecutableDefinition, args: Record<string, unknown>) {
	return definition.execute("call-1", args, undefined, undefined, {});
}

async function refusalOf(definition: ExecutableDefinition, args: Record<string, unknown>): Promise<string> {
	try {
		await executeWith(definition, args);
	} catch (error) {
		if (error instanceof Error) return error.message;
		throw new Error("refusal was not an Error");
	}
	throw new Error("expected the call to be refused");
}

for (const [flavor, parameters] of [
	["zod", zodTool()],
	["typebox", typeboxTool()],
] as const) {
	describe(`omompTool (${flavor})`, () => {
		test("blank optional enum, min(1), regex and plain string fields are omitted instead of refused", async () => {
			const { definition, calls } = makeTool(parameters);
			const result = await executeWith(definition, { op: "run", mode: " ", note: "  ", id: " ", code: " " });
			expect(result).toEqual({ content: [{ type: "text", text: "ok" }] });
			expect(calls).toHaveLength(1);
			expect(calls[0]?.params).toEqual({ op: "run" });
		});

		test("empty arrays and nulls are omitted", async () => {
			const { definition, calls } = makeTool(parameters);
			await executeWith(definition, {
				op: "run",
				items: [],
				note: null,
				mode: null,
				count: null,
			});
			expect(calls[0]?.params).toEqual({ op: "run" });
		});

		test('the strings "[]" and "{}" on string fields are real input, and 0/false survive', async () => {
			const { definition, calls } = makeTool(parameters);
			await executeWith(definition, { op: "run", note: "[]", id: "{}", count: 0, flag: false });
			expect(calls[0]?.params).toEqual({ op: "run", note: "[]", id: "{}", count: 0, flag: false });
		});

		test("a required field left blank is refused exactly as omitting it", async () => {
			const { definition, calls } = makeTool(parameters);
			const blankError = await refusalOf(definition, { op: " ", note: "x" });
			const omittedError = await refusalOf(definition, { note: "x" });
			expect(blankError).toBe(omittedError);
			expect(calls).toHaveLength(0);
		});

		test("all-blank string arrays are omitted, while mixed or null elements still refuse", async () => {
			const { definition, calls } = makeTool(parameters);
			await executeWith(definition, { op: "run", items: [""] });
			expect(calls[0]?.params).toEqual({ op: "run" });
			await executeWith(definition, { op: "run", items: [" ", "\t"] });
			expect(calls[1]?.params).toEqual({ op: "run" });
			const nullOnly = await refusalOf(definition, { op: "run", items: [null] });
			expect(nullOnly).toContain("items[0]");
			expect(calls).toHaveLength(2);
		});

		test("an empty array element refuses with field path and index, execute never runs", async () => {
			const { definition, calls } = makeTool(parameters);
			const message = await refusalOf(definition, { op: "run", items: ["a", " ", "c"] });
			expect(message.startsWith('Validation failed for tool "probe"')).toBe(true);
			expect(message).toContain("items[1]");
			expect(calls).toHaveLength(0);
		});

		test("an object element that normalizes to {} refuses with path and index", async () => {
			const { definition, calls } = makeTool(parameters);
			const message = await refusalOf(definition, { op: "run", rows: [{ cell: "ok" }, { cell: " " }] });
			expect(message).toContain("rows[1]");
			expect(calls).toHaveLength(0);
		});

		test("a null array element refuses whatever the element type", async () => {
			const { definition, calls } = makeTool(parameters);
			const message = await refusalOf(definition, { op: "run", items: ["a", null] });
			expect(message).toContain("items[1]");
			expect(calls).toHaveLength(0);
		});

		test("verbatim fields keep whitespace-only values and drop only the empty string", async () => {
			const { definition, calls } = makeTool(parameters);
			await executeWith(definition, { op: "run", chars: " " });
			expect(calls[0]?.params).toEqual({ op: "run", chars: " " });
			await executeWith(definition, { op: "run", chars: "\n" });
			expect(calls[1]?.params).toEqual({ op: "run", chars: "\n" });
			await executeWith(definition, { op: "run", chars: "\t" });
			expect(calls[2]?.params).toEqual({ op: "run", chars: "\t" });
			await executeWith(definition, { op: "run", chars: "" });
			expect(calls[3]?.params).toEqual({ op: "run" });
		});

		test("a non-empty invalid enum value carries the host refusal text and execute never runs", async () => {
			const { definition, calls } = makeTool(parameters);
			const message = await refusalOf(definition, { op: "bogus" });
			expect(message.startsWith('Validation failed for tool "probe"')).toBe(true);
			expect(message).toContain("bogus");
			expect(calls).toHaveLength(0);
		});

		test("a non-empty value violating a numeric constraint is refused with the host text", async () => {
			const { definition, calls } = makeTool(parameters);
			const message = await refusalOf(definition, { op: "run", minutes: 0 });
			expect(message.startsWith('Validation failed for tool "probe"')).toBe(true);
			expect(calls).toHaveLength(0);
		});

		test("the host repairs enum whitespace before execute sees the value", async () => {
			const { definition, calls } = makeTool(parameters);
			await executeWith(definition, { op: "run", mode: " trash " });
			expect(calls[0]?.params).toEqual({ op: "run", mode: "trash" });
		});

		test("a stringified array is repaired by the host before execute sees it", async () => {
			const { definition, calls } = makeTool(parameters);
			await executeWith(definition, { op: "run", items: '["a","b"]' });
			expect(calls[0]?.params).toEqual({ op: "run", items: ["a", "b"] });
		});

		test("a stringified empty array is omitted after repair", async () => {
			const { definition, calls } = makeTool(parameters);
			await executeWith(definition, { op: "run", items: "[]" });
			expect(calls[0]?.params).toEqual({ op: "run" });
		});

		test("undeclared root keys never reach execute", async () => {
			const { definition, calls } = makeTool(parameters);
			await executeWith(definition, { op: "run", extra: 1, another: { nested: true } });
			expect(calls[0]?.params).toEqual({ op: "run" });
		});

		test("nested object fields emptied bottom-up are omitted", async () => {
			const { definition, calls } = makeTool(parameters);
			await executeWith(definition, { op: "run", filter: { inner: " ", deep: { leaf: "  " } } });
			expect(calls[0]?.params).toEqual({ op: "run" });
		});

		test("nested undeclared keys follow the schema library extras policy", async () => {
			const { definition, calls } = makeTool(parameters);
			await executeWith(definition, { op: "run", filter: { inner: " ", unknownKey: 1 } });
			if (flavor === "typebox") {
				expect(calls[0]?.params).toEqual({ op: "run", filter: { unknownKey: 1 } });
			} else {
				expect(calls[0]?.params).toEqual({ op: "run" });
			}
		});

		test("the returned definition carries lenientArgValidation", () => {
			const { definition } = makeTool(parameters);
			expect("lenientArgValidation" in definition && definition.lenientArgValidation === true).toBe(true);
		});
	});
}

test("accessor description and parameters stay live: never read at registration, read per call", async () => {
	let ready = false;
	let narrow = false;
	const wide = z.object({ op: z.enum(["run", "stop"]), note: z.string().optional() });
	const strict = z.object({ op: z.enum(["run"]) });
	const seen: unknown[] = [];
	const definition = omompTool({
		name: "live",
		get description(): string {
			if (!ready) throw new Error("Settings not initialized");
			return narrow ? "narrow" : "wide";
		},
		get parameters() {
			if (!ready) throw new Error("Settings not initialized");
			return narrow ? strict : wide;
		},
		execute(_toolCallId: string, params: unknown) {
			seen.push(params);
			return Promise.resolve({ content: [] });
		},
	});
	ready = true;
	expect(definition.description).toBe("wide");
	await executeWith(definition, { op: "stop", note: " " });
	narrow = true;
	expect(definition.description).toBe("narrow");
	expect(await refusalOf(definition, { op: "stop" })).toContain('Validation failed for tool "live"');
	expect(seen).toEqual([{ op: "stop" }]);
});

test("an accessor parameters that is not an omptype schema is refused when the tool runs", async () => {
	const definition = omompTool({
		name: "late",
		get parameters() {
			return { type: "object" };
		},
		execute() {
			return Promise.resolve({ content: [] });
		},
	});
	expect(await refusalOf(definition, {})).toBe("omompTool(late): parameters must be a schema created by @oh-my-pi/omptype");
});

test("omompTool refuses parameters that are not an omptype schema", () => {
	const jsonSchema = { type: "object", properties: { a: { type: "string" } } };
	expect(() => omompTool({ name: "plain", parameters: jsonSchema, async execute() {} })).toThrow(
		"omompTool(plain): parameters must be a schema created by @oh-my-pi/omptype",
	);
});

describe("descriptionProblems", () => {
	const index = [TOPIC_INDEX_HEADER, "- `help://t/a` — first", "- `help://t/b` — second"];

	test("counts the body in code points and stops at 99", () => {
		expect(descriptionProblems("t", "é".repeat(99))).toEqual([]);
		expect(descriptionProblems("t", "é".repeat(100))).toEqual([{ kind: "body-too-long", length: 100 }]);
	});

	test("excludes a well-formed index from the body and checks every index line", () => {
		expect(descriptionProblems("t", ["Short.", "", ...index].join("\n"))).toEqual([]);
		expect(descriptionProblems("t", ["", ...index].join("\n"))).toEqual([{ kind: "empty-body" }]);
		expect(descriptionProblems("t", ["Short.", ...index].join("\n"))).toEqual([{ kind: "malformed-index", text: TOPIC_INDEX_HEADER }]);
		expect(descriptionProblems("t", ["Short.", "", TOPIC_INDEX_HEADER].join("\n"))).toEqual([
			{ kind: "malformed-index", text: TOPIC_INDEX_HEADER },
		]);
		expect(descriptionProblems("t", ["Short.", "", ...index, "", "More."].join("\n"))).toEqual([
			{ kind: "malformed-index", text: "" },
			{ kind: "malformed-index", text: "More." },
		]);
		expect(descriptionProblems("t", ["Short.", "", TOPIC_INDEX_HEADER, "- `help://u/a` — elsewhere"].join("\n"))).toEqual([
			{ kind: "foreign-topic", text: "- `help://u/a` — elsewhere" },
		]);
	});

	test("an index under another header counts toward the body", () => {
		expect(descriptionProblems("t", `Short.\n\nTopics:\n- \`help://t/a\` — ${"y".repeat(80)}`)).toEqual([
			{ kind: "body-too-long", length: 113 },
		]);
	});

	test("compares the listed topics with the declared ones in both directions", () => {
		expect(descriptionProblems("t", ["Short.", "", ...index].join("\n"), ["b", "a"])).toEqual([]);
		expect(descriptionProblems("t", ["Short.", "", ...index].join("\n"), ["a", "c"])).toEqual([
			{ kind: "missing-topic", topic: "b" },
			{ kind: "unlisted-topic", topic: "c" },
		]);
		expect(descriptionProblems("t", "Short.", ["a"])).toEqual([{ kind: "unlisted-topic", topic: "a" }]);
	});
});

describe("omompTool description", () => {
	const parameters = z.object({});
	const execute = async () => ({ content: [] });

	test("refuses a long body at registration and accepts a short body with a matching index", () => {
		expect(() => omompTool({ name: "long", description: "x".repeat(100), parameters, execute })).toThrow(
			"omompTool(long): the description body is 100 characters; keep it under 100",
		);
		const accepted = omompTool({
			name: "t",
			description: ["Short.", "", TOPIC_INDEX_HEADER, "- `help://t/a` — first"].join("\n"),
			docTopics: () => ({ a: "# A" }),
			parameters,
			execute,
		});
		expect(accepted.description).toContain("Short.");
	});

	test("refuses topics the index and docTopics disagree on", () => {
		expect(() => omompTool({ name: "t", description: "Short.", docTopics: () => ({ a: "# A" }), parameters, execute })).toThrow(
			"docTopics() has the topic 'a', and the description's index does not list help://t/a",
		);
	});

	test("checks a description getter on every read and leaves definitions without a description alone", () => {
		let text = "Short.";
		const wrapped = omompTool({
			name: "g",
			get description() {
				return text;
			},
			parameters,
			execute,
		});
		expect(wrapped.description).toBe("Short.");
		text = "y".repeat(120);
		expect(() => wrapped.description).toThrow("omompTool(g): the description body is 120 characters");
		expect(() => omompTool({ name: "internal", parameters, execute })).not.toThrow();
	});
});

describe("verbatim", () => {
	test("the emitted JSON Schema is unchanged by the marker", () => {
		const plain = z.string().optional().describe("input");
		const marked = verbatim(z.string().optional().describe("input"));
		expect(JSON.stringify(marked.toJsonSchema())).toBe(JSON.stringify(plain.toJsonSchema()));
		const plainTb = Type.Optional(Type.String({ description: "input" }));
		const markedTb = verbatim(Type.Optional(Type.String({ description: "input" })));
		expect(JSON.stringify(markedTb.toJsonSchema())).toBe(JSON.stringify(plainTb.toJsonSchema()));
	});

	test("a field described before optional stays verbatim in every tool that embeds it", async () => {
		const chars = verbatim(z.string().describe("verbatim input").optional());
		const tools = [makeTool(z.object({ chars })), makeTool(z.object({ chars, note: z.string().optional() }))];
		for (const { definition, calls } of tools) {
			await executeWith(definition, { chars: " " });
			await executeWith(definition, { chars: "" });
			expect(calls.map((call) => call.params)).toEqual([{ chars: " " }, {}]);
		}
		const described = verbatim(z.string().describe("required verbatim"));
		const { definition, calls } = makeTool(z.object({ text: described }));
		await executeWith(definition, { text: "\n" });
		expect(calls[0]?.params).toEqual({ text: "\n" });
	});

	test("marking one schema does not poison other string schemas", async () => {
		verbatim(z.string().optional().describe("input"));
		const parameters = z.object({
			note: z.string().optional().describe("ordinary note"),
		});
		const { definition, calls } = makeTool(parameters);
		await executeWith(definition, { note: " " });
		expect(calls[0]?.params).toEqual({});
	});
});
