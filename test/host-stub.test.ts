import { describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { stubExtensionApi, stubExtensionContext, UnstubbedHostMember } from "../src/host-stub.ts";

function plugin(pi: ExtensionAPI): void {
	pi.on("session_start", () => {});
	pi.registerTool({
		name: "probe",
		label: "Probe",
		description: "probe",
		parameters: pi.typebox.Type.Object({}),
		execute: async () => ({ content: [] }),
	});
}

function thrown(run: () => unknown): unknown {
	try {
		run();
	} catch (error) {
		return error;
	}
	return undefined;
}

describe("stubExtensionApi", () => {
	test("hands a plugin factory the members it was built from and names the first member it was not", () => {
		const registered: string[] = [];
		const events: string[] = [];
		const pi = stubExtensionApi({
			registerTool: (definition) => {
				registered.push(definition.name);
			},
			on: (event: string) => {
				events.push(event);
			},
		});
		const error = thrown(() => plugin(pi));
		expect(events).toEqual(["session_start"]);
		expect(registered).toEqual([]);
		expect(error).toBeInstanceOf(UnstubbedHostMember);
		expect(error instanceof UnstubbedHostMember ? [error.owner, error.member] : []).toEqual(["ExtensionAPI", "typebox"]);
	});

	test("reads the final tool call support it was given and undefined when it was not", () => {
		expect([stubExtensionApi({ supportsFinalToolCall: true }).supportsFinalToolCall, stubExtensionApi({}).supportsFinalToolCall]).toEqual([
			true,
			undefined,
		]);
	});

	test("rejects a member whose signature does not match the host's at compile time", () => {
		const wrong = () => 1;
		const pi = stubExtensionApi({
			// @ts-expect-error getActiveTools returns string[] in the host API
			getActiveTools: wrong,
		});
		expect(Object.is(pi.getActiveTools, wrong)).toBe(true);
	});
});

describe("stubExtensionContext", () => {
	test("reads absent optional members as undefined and an explicit undefined model as given", () => {
		const ctx: ExtensionContext = stubExtensionContext({ cwd: "/work", hasUI: false, model: undefined });
		expect([ctx.cwd, ctx.hasUI, ctx.model, ctx.memory, ctx.toolContext, ctx.invokeTool, ctx.sessionModes]).toEqual([
			"/work",
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
		]);
	});

	test("answers the approval mode it was given and throws when it was not", () => {
		expect(stubExtensionContext({ getApprovalMode: () => "write" }).getApprovalMode()).toBe("write");
		const error = thrown(() => stubExtensionContext({ cwd: "/work" }).getApprovalMode);
		expect(error instanceof UnstubbedHostMember ? [error.owner, error.member] : []).toEqual(["ExtensionContext", "getApprovalMode"]);
	});

	test("hands back the job and agent starters it was given and undefined when they were not", () => {
		const startAsyncJob = () => "job";
		const startAgent = () => Promise.reject(new Error("not started"));
		const given = stubExtensionContext({ startAsyncJob, startAgent });
		const absent = stubExtensionContext({ cwd: "/work" });
		expect([given.startAsyncJob, given.startAgent, absent.startAsyncJob, absent.startAgent]).toEqual([
			startAsyncJob,
			startAgent,
			undefined,
			undefined,
		]);
	});

	test("throws for a required member, the model included, that was not given", () => {
		const ctx = stubExtensionContext({ cwd: "/work" });
		const errors = [thrown(() => ctx.model), thrown(() => ctx.ui)];
		expect(errors.map((error) => (error instanceof UnstubbedHostMember ? `${error.owner}.${error.member}` : String(error)))).toEqual([
			"ExtensionContext.model",
			"ExtensionContext.ui",
		]);
	});
});
