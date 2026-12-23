import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export const TODO_OVERTIME_EVENT = "omp-todo-ng:overtime";

export type TodoOvertime = {
	readonly agentId: string;
	readonly phase: string;
	readonly title: string;
	readonly estimatedMinutes: number;
	readonly elapsedMs: number;
	readonly dueAt: number;
	readonly overrun: number;
};

export type TodoOvertimeReport = { readonly overtime: TodoOvertime; readonly take: () => void };

export type TodoOvertimeOutcome = "taken" | "untaken";

function recordOf(value: unknown): Readonly<Record<string, unknown>> | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	return value as Readonly<Record<string, unknown>>;
}

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function parseOvertime(value: unknown): TodoOvertime | undefined {
	const record = recordOf(value);
	if (record === undefined) return undefined;
	const { agentId, phase, title, estimatedMinutes, elapsedMs, dueAt, overrun } = record;
	if (typeof agentId !== "string" || agentId.trim().length === 0) return undefined;
	if (typeof phase !== "string" || typeof title !== "string") return undefined;
	if (!isFiniteNumber(estimatedMinutes) || !isFiniteNumber(elapsedMs) || !isFiniteNumber(dueAt) || !isFiniteNumber(overrun)) {
		return undefined;
	}
	return { agentId, phase, title, estimatedMinutes, elapsedMs, dueAt, overrun };
}

export function parseTodoOvertimeReport(value: unknown): TodoOvertimeReport | undefined {
	const record = recordOf(value);
	if (record === undefined) return undefined;
	const { take } = record;
	const overtime = parseOvertime(record.overtime);
	if (overtime === undefined || typeof take !== "function") return undefined;
	return {
		overtime,
		take: () => {
			take();
		},
	};
}

export type TodoOvertimeEvents = Pick<ExtensionAPI["events"], "emit">;

export function reportTodoOvertime(events: TodoOvertimeEvents, overtime: TodoOvertime): TodoOvertimeOutcome {
	let outcome: TodoOvertimeOutcome = "untaken";
	events.emit(TODO_OVERTIME_EVENT, {
		overtime,
		take: () => {
			outcome = "taken";
		},
	});
	return outcome;
}
