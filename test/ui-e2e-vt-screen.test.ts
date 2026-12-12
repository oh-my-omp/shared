import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { createE2eLogger } from "../lib/ui-e2e/logger.ts";
import { buildConfigJson } from "../lib/ui-e2e/provider.ts";
import { createVtScreen } from "../lib/ui-e2e/vt-screen.ts";
import { tuiStyleKey, tuiStylesDiffer } from "../src/ui-e2e.ts";

describe("VT styled cell grid", () => {
	test("preserves RGB foreground, italic, dim, CJK wide glyphs, indent, and adjacent lines", async () => {
		const vt = createVtScreen({ cols: 80, rows: 20 });
		try {
			await vt.write(
				[
					" \u001b[38;2;162;168;180m\u001b[3mLet me check the settings.\u001b[23m\u001b[39m",
					"",
					" \u001b[38;2;162;168;180mThinking translation · Block 1 · 1/1\u001b[39m",
					" \u001b[2m▏\u001b[22m \u001b[38;2;162;168;180m\u001b[3m让我检查一下设置。\u001b[23m\u001b[39m",
					"",
					" 这是正式回答的正文。",
				].join("\r\n"),
			);
			const screen = vt.snapshot();
			const thinking = screen.findText("Let me check the settings.")[0];
			const translation = screen.findText("让我检查一下设置。")[0];
			const prose = screen.findText("这是正式回答的正文。")[0];

			expect(thinking).toBeDefined();
			expect(translation).toBeDefined();
			expect(prose).toBeDefined();
			if (thinking === undefined || translation === undefined || prose === undefined) throw new Error("missing matches");

			expect(thinking.indent).toBe(1);
			expect(thinking.dominantStyle.italic).toBe(true);
			expect(thinking.dominantStyle.fg).toEqual({ kind: "rgb", r: 162, g: 168, b: 180 });

			expect(translation.col).toBe(3);
			expect(translation.dominantStyle).toEqual(thinking.dominantStyle);
			expect(translation.nextLine).toBe("");

			expect(prose.indent).toBe(1);
			expect(prose.dominantStyle.italic).toBe(false);
			expect(prose.dominantStyle.fg).toEqual({ kind: "default" });
			expect(tuiStylesDiffer(translation.dominantStyle, prose.dominantStyle)).toBe(true);
			expect(tuiStyleKey(translation.dominantStyle)).toContain("#a2a8b4");
			expect(tuiStyleKey(translation.dominantStyle)).toContain("italic");
			expect(screen.hasControlLeak()).toEqual([]);
			expect(vt.renderHtml("test")).toContain("font-style:italic");
		} finally {
			vt.dispose();
		}
	});

	test("detects identical unstyled translation and prose rows", async () => {
		const vt = createVtScreen({ cols: 80, rows: 20 });
		try {
			await vt.write(["让我检查一下设置。", " 这是正式回答的正文。"].join("\r\n"));
			const screen = vt.snapshot();
			const translation = screen.findText("让我检查一下设置。")[0];
			const prose = screen.findText("这是正式回答的正文。")[0];
			expect(translation).toBeDefined();
			expect(prose).toBeDefined();
			if (translation === undefined || prose === undefined) throw new Error("missing matches");
			expect(tuiStylesDiffer(translation.dominantStyle, prose.dominantStyle)).toBe(false);
		} finally {
			vt.dispose();
		}
	});

	test("answers mode 2031 color-scheme queries for dark and light appearance", async () => {
		for (const [appearance, expected] of [
			["dark", "\u001b[?997;1n"],
			["light", "\u001b[?997;2n"],
		] as const) {
			const replies: string[] = [];
			const vt = createVtScreen({ cols: 80, rows: 20, appearance, onResponse: (data) => replies.push(data) });
			try {
				await vt.write("\u001b[?996n");
				expect(replies).toContain(expected);
			} finally {
				vt.dispose();
			}
		}
	});

	test("E2E logger writes timestamped lines to run.log and buildConfigJson forces auth.encrypt off", () => {
		const dir = mkdtempSync(path.join("/tmp", "omomp-ui-e2e-log-test-"));
		try {
			const logger = createE2eLogger(dir, { quiet: true });
			logger.info("gate/demo", "PASS (2 surfaces)");
			logger.child("tui/s1").warn("slow startup");
			const text = readFileSync(logger.runLogFile, "utf8");
			expect(text).toContain("[INFO] [gate/demo] PASS (2 surfaces)");
			expect(text).toContain("[WARN] [tui/s1] slow startup");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		const cfg = JSON.parse(
			buildConfigJson({
				id: "s1",
				covers: [],
				provider: { kind: "by-model", turns: {} },
				steps: [],
				activationMarkers: ["ok"],
			}),
		);
		expect(cfg.auth).toEqual({ encrypt: false });
	});
});
