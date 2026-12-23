import { describe, expect, test } from "bun:test";
import {
	parseTodoOvertimeReport,
	reportTodoOvertime,
	TODO_OVERTIME_EVENT,
	type TodoOvertime,
	type TodoOvertimeOutcome,
} from "../src/todo-overtime.ts";

const overtime: TodoOvertime = {
	agentId: "Worker",
	phase: "Build",
	title: "Wire it",
	estimatedMinutes: 5,
	elapsedMs: 600_000,
	notice: 2,
	overrun: 1,
	spans: [
		{ start: "a1", end: "b2" },
		{ start: "c3", end: null },
	],
};

function bus(listener?: (data: unknown) => void): { emit(channel: string, data: unknown): void } {
	return {
		emit(channel, data) {
			if (channel === TODO_OVERTIME_EVENT) listener?.(data);
		},
	};
}

const taking = (delivery: () => Promise<TodoOvertimeOutcome>, seen: TodoOvertime[] = []) =>
	bus((data) => {
		const report = parseTodoOvertimeReport(data);
		if (report === undefined) return;
		seen.push(report.overtime);
		report.take(delivery());
	});

describe("reportTodoOvertime", () => {
	test("is undelivered without a listener, or with one that does not take the report", async () => {
		expect(await reportTodoOvertime(bus(), overtime)).toBe("undelivered");
		expect(
			await reportTodoOvertime(
				bus(() => {}),
				overtime,
			),
		).toBe("undelivered");
	});

	test("settles with what the taker's delivery came to, a failed delivery being undelivered", async () => {
		const seen: TodoOvertime[] = [];
		expect(
			await reportTodoOvertime(
				taking(async () => "delivered", seen),
				overtime,
			),
		).toBe("delivered");
		expect(seen).toEqual([overtime]);
		expect(
			await reportTodoOvertime(
				taking(async () => "undelivered"),
				overtime,
			),
		).toBe("undelivered");
		expect(
			await reportTodoOvertime(
				taking(() => Promise.reject(new Error("gone"))),
				overtime,
			),
		).toBe("undelivered");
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
			{ overtime: { ...overtime, elapsedMs: Number.NaN }, take },
			{ overtime: { ...overtime, notice: 0 }, take },
			{ overtime: { ...overtime, title: undefined }, take },
			{ overtime: { ...overtime, spans: undefined }, take },
			{ overtime: { ...overtime, spans: [{ start: "a'; DROP", end: null }] }, take },
			{ overtime: { ...overtime, spans: [{ start: "a1" }] }, take },
		]) {
			expect(parseTodoOvertimeReport(value)).toBeUndefined();
		}
	});
});
