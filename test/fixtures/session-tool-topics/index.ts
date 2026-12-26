import { AgentRegistry, type ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import {
	addSessionToolTopics,
	removeSessionToolTopic,
	setSessionToolTopicSource,
	upsertSessionToolTopic,
} from "../../../src/internal-url.ts";

export default function sessionToolTopics(pi: ExtensionAPI): void {
	const dynamicEntries = new Map<string, string>([["dyn-a", "DYNAMIC_A_V1"]]);
	pi.on("session_start", (_event, ctx) => {
		if (process.env.FIXTURE_TOPICS !== "on") return;
		const session = AgentRegistry.global().get(ctx.agent.id)?.session;
		if (!session || !isLocalAgentSession(session)) throw new Error("the fixture found no session for its agent");
		addSessionToolTopics(session, "tests/session-tool-topics", [
			{ tool: "read", topic: "extra", title: "Extra", when: "in a test", body: "FIXTURE_READ_BODY" },
			{ tool: "grep", topic: "extra", title: "Extra", when: "in a test", body: "FIXTURE_GREP_BODY" },
		]);
		if (process.env.FIXTURE_DYNAMIC_SOURCE === "on") {
			setSessionToolTopicSource(session, "tests/session-tool-topics", {
				tool: "grep",
				topics: () => Object.fromEntries(dynamicEntries),
			});
		}
	});
	pi.on("before_agent_start", (event, ctx) => {
		if (process.env.FIXTURE_TOPICS !== "on") return;
		const session = AgentRegistry.global().get(ctx.agent.id)?.session;
		if (!session || !isLocalAgentSession(session)) return;
		if (event.prompt.includes("MUTATE_UPSERT")) {
			upsertSessionToolTopic(session, "tests/session-tool-topics", {
				tool: "read",
				topic: "runtime",
				title: "Runtime",
				when: "runtime",
				body: "RUNTIME_V1",
			});
			dynamicEntries.set("dyn-a", "DYNAMIC_A_V2");
			dynamicEntries.set("dyn-b", "DYNAMIC_B_V1");
		} else if (event.prompt.includes("MUTATE_UPDATE_AND_REMOVE")) {
			upsertSessionToolTopic(session, "tests/session-tool-topics", {
				tool: "read",
				topic: "runtime",
				title: "Runtime",
				when: "runtime",
				body: "RUNTIME_V2",
			});
			removeSessionToolTopic(session, "tests/session-tool-topics", "read", "extra");
			dynamicEntries.delete("dyn-a");
		}
	});
}
