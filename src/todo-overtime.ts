import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export const TODO_OVERTIME_EVENT = "omp-todo-ng:overtime";

export type TodoSpan = { readonly start: string; readonly end: string | null };

export type TodoOvertime = {
	readonly agentId: string;
	readonly phase: string;
	readonly title: string;
	readonly estimatedMinutes: number;
	readonly elapsedMs: number;
	readonly notice: number;
	readonly overrun: number;
	readonly spans: readonly TodoSpan[];
};

export type TodoOvertimeOutcome = "delivered" | "undelivered";

export type TodoOvertimeReport = {
	readonly overtime: TodoOvertime;
	readonly take: (delivery: Promise<TodoOvertimeOutcome>) => void;
};

function recordOf(value: unknown): Readonly<Record<string, unknown>> | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	return value as Readonly<Record<string, unknown>>;
}

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 1;

const isEntryId = (value: unknown): value is string => typeof value === "string" && /^[\w-]+$/.test(value);

function parseSpans(value: unknown): readonly TodoSpan[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const spans: TodoSpan[] = [];
	for (const item of value) {
		const record = recordOf(item);
		if (record === undefined || !isEntryId(record.start) || (record.end !== null && !isEntryId(record.end))) return undefined;
		spans.push({ start: record.start, end: record.end });
	}
	return spans;
}

export function parseTodoOvertime(value: unknown): TodoOvertime | undefined {
	const record = recordOf(value);
	if (record === undefined) return undefined;
	const { agentId, phase, title, estimatedMinutes, elapsedMs, notice, overrun } = record;
	if (typeof agentId !== "string" || agentId.trim().length === 0) return undefined;
	if (typeof phase !== "string" || typeof title !== "string") return undefined;
	if (!isFiniteNumber(estimatedMinutes) || !isFiniteNumber(elapsedMs) || !isCount(notice) || !isCount(overrun)) return undefined;
	const spans = parseSpans(record.spans);
	if (spans === undefined) return undefined;
	return { agentId, phase, title, estimatedMinutes, elapsedMs, notice, overrun, spans };
}

export function parseTodoOvertimeReport(value: unknown): TodoOvertimeReport | undefined {
	const record = recordOf(value);
	if (record === undefined) return undefined;
	const { take } = record;
	const overtime = parseTodoOvertime(record.overtime);
	if (overtime === undefined || typeof take !== "function") return undefined;
	return {
		overtime,
		take: (delivery) => {
			take(delivery);
		},
	};
}

export type TodoOvertimeEvents = Pick<ExtensionAPI["events"], "emit">;

export function reportTodoOvertime(events: TodoOvertimeEvents, overtime: TodoOvertime): Promise<TodoOvertimeOutcome> {
	let taken: Promise<TodoOvertimeOutcome> | undefined;
	events.emit(TODO_OVERTIME_EVENT, {
		overtime,
		take: (delivery: Promise<TodoOvertimeOutcome>) => {
			taken ??= delivery;
		},
	});
	return taken === undefined ? Promise.resolve("undelivered") : taken.catch(() => "undelivered");
}
