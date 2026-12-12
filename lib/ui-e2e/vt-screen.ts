import { type IBufferCell, type IBufferLine, Terminal } from "@xterm/headless";
import {
	type TuiCell,
	type TuiCellStyle,
	type TuiColor,
	type TuiControlLeak,
	type TuiRow,
	type TuiScreen,
	type TuiTextMatch,
	tuiStyleKey,
} from "../../src/ui-e2e.ts";

export type VtScreenController = {
	readonly screen: TuiScreen;
	write(chunk: string | Uint8Array): Promise<void>;
	resize(cols: number, rows: number): void;
	snapshot(): TuiScreen;
	renderHtml(title: string): string;
	dispose(): void;
};

export type VtScreenOptions = {
	readonly cols: number;
	readonly rows: number;
	readonly scrollback?: number;
	readonly appearance?: "dark" | "light";
	readonly onResponse?: (data: string) => void;
};

const DEFAULT_COLOR: TuiColor = { kind: "default" };
const DEFAULT_STYLE: TuiCellStyle = {
	fg: DEFAULT_COLOR,
	bg: DEFAULT_COLOR,
	bold: false,
	dim: false,
	italic: false,
	underline: false,
	inverse: false,
	strikethrough: false,
};

function decodeColor(isDefault: boolean, isPalette: boolean, isRgb: boolean, value: number): TuiColor {
	if (isDefault) return DEFAULT_COLOR;
	if (isRgb) return { kind: "rgb", r: (value >> 16) & 0xff, g: (value >> 8) & 0xff, b: value & 0xff };
	if (isPalette) return { kind: "palette", index: value };
	return DEFAULT_COLOR;
}

function decodeStyle(cell: IBufferCell): TuiCellStyle {
	if (cell.isAttributeDefault()) return DEFAULT_STYLE;
	return {
		fg: decodeColor(cell.isFgDefault(), cell.isFgPalette(), cell.isFgRGB(), cell.getFgColor()),
		bg: decodeColor(cell.isBgDefault(), cell.isBgPalette(), cell.isBgRGB(), cell.getBgColor()),
		bold: cell.isBold() !== 0,
		dim: cell.isDim() !== 0,
		italic: cell.isItalic() !== 0,
		underline: cell.isUnderline() !== 0,
		inverse: cell.isInverse() !== 0,
		strikethrough: cell.isStrikethrough() !== 0,
	};
}

function normalizeWidth(width: number): 0 | 1 | 2 {
	if (width === 2) return 2;
	if (width === 0) return 0;
	return 1;
}

function readRow(line: IBufferLine, index: number, scratch: IBufferCell): TuiRow {
	const cells: TuiCell[] = [];
	for (let col = 0; col < line.length; col++) {
		const cell = line.getCell(col, scratch);
		if (cell === undefined) continue;
		const width = normalizeWidth(cell.getWidth());
		const chars = cell.getChars();
		cells.push({ col, char: width === 0 ? "" : chars === "" ? " " : chars, width, style: decodeStyle(cell) });
	}
	const text = line.translateToString(true);
	let indent = 0;
	for (const cell of cells) {
		if (cell.width === 0) continue;
		if (cell.char === " " || cell.char === "") indent += cell.width;
		else break;
	}
	return { index, wrapped: line.isWrapped, text, indent: text.trim() === "" ? 0 : indent, cells };
}

function dominantStyleOf(cells: readonly TuiCell[]): TuiCellStyle {
	const counts = new Map<string, { readonly style: TuiCellStyle; count: number }>();
	for (const cell of cells) {
		if (cell.width === 0 || cell.char.trim() === "") continue;
		const key = tuiStyleKey(cell.style);
		const entry = counts.get(key);
		if (entry === undefined) counts.set(key, { style: cell.style, count: 1 });
		else entry.count += 1;
	}
	let best: { readonly style: TuiCellStyle; count: number } | undefined;
	for (const entry of counts.values()) {
		if (best === undefined || entry.count > best.count) best = entry;
	}
	return best?.style ?? DEFAULT_STYLE;
}

function matchCellsInRow(row: TuiRow, needle: string): readonly TuiTextMatch[] {
	if (needle.length === 0) return [];
	const parts: { readonly start: number; readonly end: number; readonly cell: TuiCell }[] = [];
	let offset = 0;
	for (const cell of row.cells) {
		if (cell.width === 0) continue;
		const text = cell.char === "" ? " " : cell.char;
		parts.push({ start: offset, end: offset + text.length, cell });
		offset += text.length;
	}
	const full = parts.map((part) => (part.cell.char === "" ? " " : part.cell.char)).join("");
	const matches: TuiTextMatch[] = [];
	let from = 0;
	while (from <= full.length - needle.length) {
		const hit = full.indexOf(needle, from);
		if (hit < 0) break;
		const hitEnd = hit + needle.length;
		const matchedCells = parts.filter((part) => part.end > hit && part.start < hitEnd).map((part) => part.cell);
		if (matchedCells.length > 0) {
			const first = matchedCells[0];
			const last = matchedCells[matchedCells.length - 1];
			if (first !== undefined && last !== undefined) {
				matches.push({
					row: row.index,
					col: first.col,
					endCol: last.col + Math.max(1, last.width),
					indent: row.indent,
					lineText: row.text,
					cells: matchedCells,
					dominantStyle: dominantStyleOf(matchedCells),
					prevLine: undefined,
					nextLine: undefined,
				});
			}
		}
		from = hit + 1;
	}
	return matches;
}

function isControlLeakCode(code: number): boolean {
	return (code < 0x20 && code !== 0x0a) || code === 0x7f;
}

function cssColor(color: TuiColor, fallback: string): string {
	switch (color.kind) {
		case "default":
			return fallback;
		case "rgb":
			return `rgb(${color.r}, ${color.g}, ${color.b})`;
		case "palette":
			return paletteCss(color.index);
	}
}

const ANSI_16 = [
	"#1e1e2e",
	"#f38ba8",
	"#a6e3a1",
	"#f9e2af",
	"#89b4fa",
	"#cba6f7",
	"#94e2d5",
	"#cdd6f4",
	"#585b70",
	"#f38ba8",
	"#a6e3a1",
	"#f9e2af",
	"#89b4fa",
	"#cba6f7",
	"#94e2d5",
	"#ffffff",
] as const;

function paletteCss(index: number): string {
	if (index >= 0 && index < ANSI_16.length) return ANSI_16[index] ?? "#cdd6f4";
	if (index >= 16 && index <= 231) {
		const offset = index - 16;
		const r = Math.floor(offset / 36);
		const g = Math.floor((offset % 36) / 6);
		const b = offset % 6;
		const scale = (n: number) => (n === 0 ? 0 : 55 + n * 40);
		return `rgb(${scale(r)}, ${scale(g)}, ${scale(b)})`;
	}
	if (index >= 232 && index <= 255) {
		const shade = 8 + (index - 232) * 10;
		return `rgb(${shade}, ${shade}, ${shade})`;
	}
	return "#cdd6f4";
}

function escapeHtml(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function rowToHtml(row: TuiRow): string {
	const chunks: string[] = [];
	let currentKey = "";
	let currentStyle: TuiCellStyle | undefined;
	let buffer = "";
	const flush = (): void => {
		if (buffer.length === 0) return;
		if (currentStyle === undefined || currentKey === tuiStyleKey(DEFAULT_STYLE)) {
			chunks.push(escapeHtml(buffer));
		} else {
			const rules: string[] = [];
			if (currentStyle.fg.kind !== "default") rules.push(`color:${cssColor(currentStyle.fg, "#e8ecf4")}`);
			if (currentStyle.bg.kind !== "default") rules.push(`background:${cssColor(currentStyle.bg, "transparent")}`);
			if (currentStyle.bold) rules.push("font-weight:700");
			if (currentStyle.dim) rules.push("opacity:0.65");
			if (currentStyle.italic) rules.push("font-style:italic");
			if (currentStyle.underline) rules.push("text-decoration:underline");
			if (currentStyle.strikethrough) rules.push("text-decoration:line-through");
			if (currentStyle.inverse) rules.push("filter:invert(1)");
			chunks.push(`<span style="${rules.join(";")}">${escapeHtml(buffer)}</span>`);
		}
		buffer = "";
	};
	for (const cell of row.cells) {
		if (cell.width === 0) continue;
		const key = tuiStyleKey(cell.style);
		if (key !== currentKey) {
			flush();
			currentKey = key;
			currentStyle = cell.style;
		}
		buffer += cell.char;
	}
	flush();
	return chunks.join("").replace(/ +$/, "");
}

function buildSnapshot(terminal: Terminal, rawAnsi: string): TuiScreen {
	const active = terminal.buffer.active;
	const scratch = active.getNullCell();
	const rows: TuiRow[] = [];
	for (let y = 0; y < active.length; y++) {
		const line = active.getLine(y);
		if (line === undefined) continue;
		rows.push(readRow(line, y, scratch));
	}
	while (rows.length > 0 && rows[rows.length - 1]?.text === "") rows.pop();
	const lines = rows.map((row) => row.text);
	const rowAt = (index: number): TuiRow | undefined => rows[index];
	const findText = (needle: string): readonly TuiTextMatch[] => {
		const found: TuiTextMatch[] = [];
		for (const row of rows) {
			for (const hit of matchCellsInRow(row, needle)) {
				found.push({
					...hit,
					prevLine: rows[row.index - 1]?.text,
					nextLine: rows[row.index + 1]?.text,
				});
			}
		}
		return found;
	};
	const hasControlLeak = (): readonly TuiControlLeak[] => {
		const leaks: TuiControlLeak[] = [];
		for (const row of rows) {
			for (const cell of row.cells) {
				if (cell.width === 0 || cell.char.length === 0) continue;
				for (const char of cell.char) {
					const code = char.codePointAt(0) ?? 0;
					if (isControlLeakCode(code)) leaks.push({ row: row.index, col: cell.col, code });
				}
			}
		}
		return leaks;
	};
	const dumpAnnotated = (): string => {
		const out: string[] = [];
		for (const row of rows) {
			if (row.text.trim() === "") {
				out.push(`R${String(row.index).padStart(3, "0")} <blank>`);
				continue;
			}
			const style = dominantStyleOf(row.cells);
			out.push(`R${String(row.index).padStart(3, "0")} [indent=${row.indent} ${tuiStyleKey(style)}] ${JSON.stringify(row.text)}`);
		}
		return out.join("\n");
	};
	return {
		cols: terminal.cols,
		rows: terminal.rows,
		lines,
		rawAnsi,
		rowAt,
		findText,
		hasControlLeak,
		dumpAnnotated,
	};
}

export function createVtScreen(options: VtScreenOptions): VtScreenController {
	const terminal = new Terminal({
		cols: options.cols,
		rows: options.rows,
		scrollback: options.scrollback ?? 2000,
		allowProposedApi: true,
	});
	const appearance = options.appearance ?? "dark";
	const send = (reply: string): void => {
		options.onResponse?.(reply);
	};
	terminal.onData((data) => send(data));
	terminal.parser.registerCsiHandler({ prefix: "?", final: "n" }, (params) => {
		if (params[0] === 996) {
			send(appearance === "light" ? "\u001b[?997;2n" : "\u001b[?997;1n");
			return true;
		}
		return false;
	});
	terminal.parser.registerCsiHandler({ prefix: "?", final: "u" }, () => {
		send("\u001b[?0u");
		return true;
	});
	let rawAnsi = "";
	const decoder = new TextDecoder();
	const snapshot = (): TuiScreen => buildSnapshot(terminal, rawAnsi);
	return {
		get screen() {
			return snapshot();
		},
		write(chunk) {
			const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
			rawAnsi += text;
			return new Promise<void>((resolve) => terminal.write(text, resolve));
		},
		resize(cols, rows) {
			terminal.resize(cols, rows);
		},
		snapshot,
		renderHtml(title) {
			const snap = snapshot();
			const rows: string[] = [];
			for (let index = 0; index < snap.lines.length; index++) {
				const row = snap.rowAt(index);
				if (row !== undefined) rows.push(rowToHtml(row));
			}
			const bg = appearance === "light" ? "#f7f8fa" : "#14161c";
			const fg = appearance === "light" ? "#1f2328" : "#e8ecf4";
			return [
				"<!doctype html>",
				'<meta charset="utf-8">',
				`<title>${escapeHtml(title)}</title>`,
				`<style>body{margin:0;padding:16px;background:${bg};color:${fg};font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace}pre{margin:0;white-space:pre}</style>`,
				`<pre>${rows.join("\n")}</pre>`,
				"",
			].join("\n");
		},
		dispose() {
			terminal.dispose();
		},
	};
}
