import { checkPrefixTransition, MAIN_LANE, type PolicedSnapshot, type PrefixViolation } from "./prefix-oracle.ts";
import { chooseRule, type ScenarioSpec } from "./scenario.ts";
import { encodeModelAction, snapshotRequest, wireApiOfPath } from "./wire-codecs.ts";
import type { ModelAction, WireApi, WireRequestSnapshot } from "./wire-schema.ts";

export type ProviderDiagnostic =
	| { readonly kind: "unknown-scenario"; readonly path: string }
	| { readonly kind: "wrong-endpoint"; readonly scenario: string; readonly expected: WireApi; readonly path: string }
	| { readonly kind: "unparsable-request"; readonly scenario: string; readonly turnIndex: number; readonly error: string }
	| { readonly kind: "unmatched-request"; readonly scenario: string; readonly turnIndex: number };

export type ScenarioTrace = {
	readonly probes: readonly string[];
	readonly timeline: readonly PolicedSnapshot[];
	readonly ruleHits: readonly (number | undefined)[];
	readonly prefixViolations: readonly PrefixViolation[];
	readonly diagnostics: readonly ProviderDiagnostic[];
};

export type HarnessProvider = {
	readonly origin: string;
	baseUrl(scenarioId: string, api: WireApi): string;
	open(spec: ScenarioSpec): void;
	trace(scenarioId: string): ScenarioTrace;
	close(scenarioId: string): ScenarioTrace;
	served(scenarioId: string, rule: number, timeoutMs: number): Promise<boolean>;
	stop(): Promise<void>;
};

type HitWaiter = { readonly rule: number; readonly resolve: (served: boolean) => void };

type Lane = {
	readonly spec: ScenarioSpec;
	readonly probes: string[];
	readonly timeline: PolicedSnapshot[];
	readonly ruleHits: (number | undefined)[];
	readonly fired: Map<number, number>;
	readonly violations: PrefixViolation[];
	readonly diagnostics: ProviderDiagnostic[];
	readonly waiters: Set<HitWaiter>;
};

const UNMATCHED: ModelAction = { kind: "emit_text", text: "harness: no scenario rule matched this request" };

export const HARNESS_MODEL_ID = "scenario-model";

function traceOf(lane: Lane): ScenarioTrace {
	return {
		probes: [...lane.probes],
		timeline: [...lane.timeline],
		ruleHits: [...lane.ruleHits],
		prefixViolations: [...lane.violations],
		diagnostics: [...lane.diagnostics],
	};
}

async function answer(lane: Lane, api: WireApi, raw: string): Promise<Response> {
	const turnIndex = lane.timeline.length;
	const scenario = lane.spec.id;
	let snapshot: WireRequestSnapshot;
	try {
		snapshot = snapshotRequest(api, turnIndex, raw);
	} catch (error) {
		lane.diagnostics.push({ kind: "unparsable-request", scenario, turnIndex, error: String(error) });
		return new Response("unparsable request", { status: 400 });
	}
	const choice = chooseRule(lane.spec.rules, snapshot, lane.fired);
	if (choice === undefined) lane.diagnostics.push({ kind: "unmatched-request", scenario, turnIndex });
	else lane.fired.set(choice.index, (lane.fired.get(choice.index) ?? 0) + 1);
	const policy = choice?.rule.prefixPolicy ?? "strict-append";
	const agentLane = choice?.rule.lane ?? MAIN_LANE;
	const previous = lane.timeline.findLast((entry) => entry.lane === agentLane);
	if (previous !== undefined) {
		const violation = checkPrefixTransition(previous.snapshot, snapshot, policy);
		if (violation !== undefined) lane.violations.push(violation);
	}
	lane.timeline.push({ snapshot, policy, lane: agentLane });
	lane.ruleHits.push(choice?.index);
	for (const waiter of lane.waiters) {
		if (waiter.rule !== choice?.index) continue;
		lane.waiters.delete(waiter);
		waiter.resolve(true);
	}
	const action =
		choice === undefined ? UNMATCHED : typeof choice.rule.action === "function" ? choice.rule.action(snapshot) : choice.rule.action;
	return encodeModelAction(api, action, {
		model: snapshot.model,
		turnIndex,
		inputBytes: raw.length,
	});
}

export function startHarnessProvider(): HarnessProvider {
	const lanes = new Map<string, Lane>();
	const strays: ProviderDiagnostic[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const [, scenario = "", ...rest] = url.pathname.split("/");
			const lane = lanes.get(decodeURIComponent(scenario));
			if (lane === undefined) {
				strays.push({ kind: "unknown-scenario", path: url.pathname });
				return new Response("unknown scenario", { status: 404 });
			}
			const route = `/${rest.join("/")}`;
			if (request.method === "GET") {
				lane.probes.push(route);
				return route.endsWith("/models")
					? Response.json({ object: "list", data: [{ id: HARNESS_MODEL_ID, object: "model", owned_by: "harness" }] })
					: new Response("not found", { status: 404 });
			}
			const api = wireApiOfPath(route);
			if (request.method !== "POST" || api !== lane.spec.api) {
				lane.diagnostics.push({ kind: "wrong-endpoint", scenario: lane.spec.id, expected: lane.spec.api, path: url.pathname });
				return new Response("wrong endpoint", { status: 404 });
			}
			return answer(lane, api, await request.text());
		},
	});
	const origin = `http://127.0.0.1:${server.port}`;
	const laneOf = (scenarioId: string): Lane => {
		const lane = lanes.get(scenarioId);
		if (lane === undefined) throw new Error(`harness provider has no open scenario ${scenarioId}`);
		return lane;
	};
	return {
		origin,
		baseUrl(scenarioId, api) {
			const root = `${origin}/${encodeURIComponent(scenarioId)}`;
			return api === "anthropic-messages" ? root : `${root}/v1`;
		},
		open(spec) {
			if (lanes.has(spec.id)) throw new Error(`harness provider already serves scenario ${spec.id}`);
			lanes.set(spec.id, {
				spec,
				probes: [],
				timeline: [],
				ruleHits: [],
				fired: new Map(),
				violations: [],
				diagnostics: [],
				waiters: new Set(),
			});
		},
		trace: (scenarioId) => traceOf(laneOf(scenarioId)),
		close(scenarioId) {
			const lane = laneOf(scenarioId);
			for (const waiter of lane.waiters) waiter.resolve(false);
			lane.waiters.clear();
			lanes.delete(scenarioId);
			return traceOf(lane);
		},
		served(scenarioId, rule, timeoutMs) {
			const lane = laneOf(scenarioId);
			if (lane.ruleHits.includes(rule)) return Promise.resolve(true);
			const { promise, resolve } = Promise.withResolvers<boolean>();
			const waiter: HitWaiter = { rule, resolve };
			lane.waiters.add(waiter);
			const timer = setTimeout(() => {
				lane.waiters.delete(waiter);
				resolve(false);
			}, timeoutMs);
			return promise.finally(() => clearTimeout(timer));
		},
		async stop() {
			await server.stop(true);
			if (strays.length > 0) throw new Error(`harness provider saw requests for no scenario: ${JSON.stringify(strays)}`);
		},
	};
}
