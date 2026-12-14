import { readFile } from "node:fs/promises";
import path from "node:path";
import { type ChannelBOptions, compileItfTrace, type ProtocolTrace } from "../../../lib/harness/trace-compiler.ts";
import { WIRE_APIS, type WireApi } from "../../../lib/harness/wire-schema.ts";

export const WITNESSES = [
	"witnessToolBatchAbortNextPrompt",
	"witnessMultiDeltaLocalCompactResume",
	"witnessRemoteCompactResume",
	"witnessSetActiveToolsMultiTurn",
	"witnessBranchSwitchResume",
] as const;

export type Witness = (typeof WITNESSES)[number];

export type ChannelBRun = { readonly witness: Witness; readonly api: WireApi };

const NATIVE_COMPACTION_APIS: readonly WireApi[] = ["anthropic-messages", "openai-responses"];

const CHANNEL_B_APIS: Readonly<Record<Witness, readonly WireApi[]>> = {
	witnessToolBatchAbortNextPrompt: NATIVE_COMPACTION_APIS,
	witnessMultiDeltaLocalCompactResume: WIRE_APIS,
	witnessRemoteCompactResume: NATIVE_COMPACTION_APIS,
	witnessSetActiveToolsMultiTurn: WIRE_APIS,
	witnessBranchSwitchResume: WIRE_APIS,
};

export const CHANNEL_B_RUNS: readonly ChannelBRun[] = WITNESSES.flatMap((witness) =>
	CHANNEL_B_APIS[witness].map((api) => ({ witness, api })),
);

export const CHANNEL_B_OPTIONS: Omit<ChannelBOptions, "id" | "api"> = {
	probeEntry: path.resolve(import.meta.dir, "..", "..", "..", "lib", "harness", "trace-probe.ts"),
	toolNames: { read: "read", todo: "bash", term: "grep" },
};

export async function witnessTrace(witness: Witness): Promise<ProtocolTrace> {
	const document: unknown = JSON.parse(await readFile(path.join(import.meta.dir, `${witness}.itf.json`), "utf8"));
	const outcome = compileItfTrace(witness, document);
	if (outcome.kind !== "compiled") throw new Error(`${witness} was skipped: ${outcome.reason} at state ${outcome.state}`);
	return outcome.trace;
}
