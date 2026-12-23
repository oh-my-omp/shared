import { describe, expect, test } from "bun:test";
import { parseTodoOvertimeReport, reportTodoOvertime, TODO_OVERTIME_EVENT, type TodoOvertime } from "../src/todo-overtime.ts";

const overtime: TodoOvertime = {
	agentId: "Worker",
	phase: "Build",
	title: "Wire it",
	estimatedMinutes: 5,
	elapsedMs: 300_000,
	dueAt: 1_000,
	overrun: 2,
};

function bus(listener?: (data: unknown) => void): { emit(channel: string, data: unknown): void } {
	return {
		emit(channel, data) {
			if (channel === TODO_OVERTIME_EVENT) listener?.(data);
		},
	};
}

describe("reportTodoOvertime", () => {
	test("is untaken without a listener, or with one that does not take the report", () => {
		expect(reportTodoOvertime(bus(), overtime)).toBe("untaken");
		expect(
			reportTodoOvertime(
				bus(() => {}),
				overtime,
			),
		).toBe("untaken");
	});

	test("is taken once a listener parses the report and takes it", () => {
		const seen: TodoOvertime[] = [];
		const outcome = reportTodoOvertime(
			bus((data) => {
				const report = parseTodoOvertimeReport(data);
				if (report === undefined) return;
				seen.push(report.overtime);
				report.take();
			}),
			overtime,
		);
		expect(outcome).toBe("taken");
		expect(seen).toEqual([overtime]);
	});
});

describe("parseTodoOvertimeReport", () => {
	test("refuses a report whose fields are missing or mistyped", () => {
		const take = () => {};
		for (const value of [
			undefined,
			{ overtime },
			{ take },
			{ overtime: { ...overtime, agentId: " " }, take },
			{ overtime: { ...overtime, dueAt: Number.NaN }, take },
			{ overtime: { ...overtime, title: undefined }, take },
		]) {
			expect(parseTodoOvertimeReport(value)).toBeUndefined();
		}
	});
});
