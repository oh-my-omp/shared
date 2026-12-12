import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export const REPLAY_CUSTOM_TYPE = "ui-e2e-replay";
export const ENV_REPORT_EVENT = "ui-e2e-replay-env";
export const REPORTED_ENV = [
	"HOME",
	"PI_CODING_AGENT_DIR",
	"OMP_DAEMON_DIR",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
	"NODE_ENV",
	"BUN_ENV",
	"OMP_AUTH_ENCRYPT",
	"UI_E2E_REPLAY_FIXTURE",
] as const;

/** The terminal identity names the plugin reports beside `REPORTED_ENV`, with every value `omp` sees. */
const REPORTED_TERMINAL_ENV = /^(?:TERM|COLORTERM|TERMINFO|(?:TERM|TERN|KITTY)_\w+)$/;

export default function replayFixture(pi: ExtensionAPI): void {
	pi.registerMessageRenderer(REPLAY_CUSTOM_TYPE, (message) => {
		const text =
			typeof message.content === "string"
				? message.content
				: message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
		return `Replayed note: ${text}`;
	});
	pi.on("session_start", () => {
		const url = process.env.OMOMP_UI_E2E_OBSERVE_URL;
		if (url === undefined || url === "") return;
		const env = Object.fromEntries(REPORTED_ENV.map((name) => [name, process.env[name] ?? null]));
		const terminal = Object.fromEntries(Object.entries(process.env).filter(([name]) => REPORTED_TERMINAL_ENV.test(name)));
		void fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ event: ENV_REPORT_EVENT, env, terminal }),
		}).catch(() => undefined);
	});
}
