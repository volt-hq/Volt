/** Terminal theme helpers. Headless processes use state.ts so they skip the syntax grammars. */
import type { EditorTheme, MarkdownTheme, SelectListTheme, SettingsListTheme } from "@hansjm10/volt-tui";
import chalk from "chalk";
import { highlight, supportsLanguage } from "../../utils/syntax-highlight.ts";
import { theme } from "./state.ts";
import type { Theme } from "./theme.ts";
import type { ThemeColor } from "./types.ts";

export * from "./state.ts";

type CliHighlightTheme = Record<string, (s: string) => string>;

let cachedHighlightThemeFor: Theme | undefined;
let cachedCliHighlightTheme: CliHighlightTheme | undefined;

function buildCliHighlightTheme(t: Theme): CliHighlightTheme {
	return {
		keyword: (s: string) => t.fg("syntaxKeyword", s),
		built_in: (s: string) => t.fg("syntaxType", s),
		literal: (s: string) => t.fg("syntaxNumber", s),
		number: (s: string) => t.fg("syntaxNumber", s),
		regexp: (s: string) => t.fg("syntaxString", s),
		string: (s: string) => t.fg("syntaxString", s),
		comment: (s: string) => t.fg("syntaxComment", s),
		doctag: (s: string) => t.fg("syntaxComment", s),
		meta: (s: string) => t.fg("muted", s),
		function: (s: string) => t.fg("syntaxFunction", s),
		title: (s: string) => t.fg("syntaxFunction", s),
		class: (s: string) => t.fg("syntaxType", s),
		type: (s: string) => t.fg("syntaxType", s),
		tag: (s: string) => t.fg("syntaxPunctuation", s),
		name: (s: string) => t.fg("syntaxKeyword", s),
		attr: (s: string) => t.fg("syntaxVariable", s),
		variable: (s: string) => t.fg("syntaxVariable", s),
		params: (s: string) => t.fg("syntaxVariable", s),
		operator: (s: string) => t.fg("syntaxOperator", s),
		punctuation: (s: string) => t.fg("syntaxPunctuation", s),
		emphasis: (s: string) => t.italic(s),
		strong: (s: string) => t.bold(s),
		link: (s: string) => t.underline(s),
		addition: (s: string) => t.fg("toolDiffAdded", s),
		deletion: (s: string) => t.fg("toolDiffRemoved", s),
	};
}

function getCliHighlightTheme(t: Theme): CliHighlightTheme {
	if (cachedHighlightThemeFor !== t || !cachedCliHighlightTheme) {
		cachedHighlightThemeFor = t;
		cachedCliHighlightTheme = buildCliHighlightTheme(t);
	}
	return cachedCliHighlightTheme;
}

/**
 * Highlight code with syntax coloring based on file extension or language.
 * Returns array of highlighted lines.
 */
export function highlightCode(code: string, lang?: string): string[] {
	// Validate language before highlighting to avoid stderr spam from cli-highlight
	const validLang = lang && supportsLanguage(lang) ? lang : undefined;
	// Skip highlighting when no valid language is specified. cli-highlight's
	// auto-detection is unreliable and can misidentify prose as AppleScript,
	// LiveCodeServer, etc., coloring random English words as keywords.
	if (!validLang) {
		return code.split("\n").map((line) => theme.fg("mdCodeBlock", line));
	}
	const opts = {
		language: validLang,
		ignoreIllegals: true,
		theme: getCliHighlightTheme(theme),
	};
	try {
		return highlight(code, opts).split("\n");
	} catch {
		return code.split("\n");
	}
}

const SHELL_CONTROL_WORDS = new Set([
	"case",
	"coproc",
	"do",
	"done",
	"elif",
	"else",
	"esac",
	"fi",
	"for",
	"function",
	"if",
	"in",
	"select",
	"then",
	"time",
	"until",
	"while",
]);
const SHELL_LIST_OPERATORS = new Set(["&", "&&", ";", ";&", ";;&", ";;", "|", "|&", "||"]);
const SHELL_REDIRECTION_PATTERN = /^(?:\d+)?(?:<<<|<<-|<<|>>|<>|>&|<&|>\||&>|>|<)/;

type ShellHighlightToken = {
	kind: "newline" | "operator" | "word";
	start: number;
	end: number;
	value: string;
};

function tokenizeShellCommand(command: string): ShellHighlightToken[] | undefined {
	const tokens: ShellHighlightToken[] = [];
	let index = 0;

	while (index < command.length) {
		const char = command[index]!;
		if (char === "\n") {
			tokens.push({ kind: "newline", start: index, end: index + 1, value: char });
			index++;
			continue;
		}
		if (/\s/.test(char)) {
			index++;
			continue;
		}
		if (char === "#") {
			const newline = command.indexOf("\n", index);
			index = newline === -1 ? command.length : newline;
			continue;
		}
		if (char === "`" || "(){}".includes(char) || command.startsWith("$(", index)) return undefined;
		if ((char === "<" || char === ">") && command[index + 1] === "(") return undefined;

		const redirection = SHELL_REDIRECTION_PATTERN.exec(command.slice(index))?.[0];
		if (redirection) {
			if (redirection.includes("<<")) return undefined;
			tokens.push({ kind: "operator", start: index, end: index + redirection.length, value: redirection });
			index += redirection.length;
			continue;
		}

		const listOperator = [";;&", "&&", "||", "|&", ";;", ";&", ";", "|", "&"].find((operator) =>
			command.startsWith(operator, index),
		);
		const negationOperator = char === "!" && (index + 1 === command.length || /\s/.test(command[index + 1]!));
		if (listOperator || negationOperator) {
			const operator = listOperator ?? "!";
			tokens.push({ kind: "operator", start: index, end: index + operator.length, value: operator });
			index += operator.length;
			continue;
		}

		const start = index;
		let quote: "'" | '"' | undefined;
		while (index < command.length) {
			const current = command[index]!;
			if (current === "\\" && quote !== "'") {
				index += Math.min(2, command.length - index);
				continue;
			}
			if (quote) {
				if (quote === '"' && (current === "`" || command.startsWith("$(", index))) return undefined;
				if (current === quote) quote = undefined;
				index++;
				continue;
			}
			if (current === "'" || current === '"') {
				quote = current;
				index++;
				continue;
			}
			if (current === "`" || "(){}".includes(current) || command.startsWith("$(", index)) return undefined;
			if (/\s/.test(current) || SHELL_REDIRECTION_PATTERN.test(command.slice(index))) break;
			if ([";", "|", "&"].includes(current)) break;
			index++;
		}
		if (quote) return undefined;
		tokens.push({ kind: "word", start, end: index, value: command.slice(start, index) });
	}

	return tokens;
}

function findShellCommandRanges(command: string): Array<{ start: number; end: number }> {
	const tokens = tokenizeShellCommand(command);
	if (!tokens) return [];

	const ranges: Array<{ start: number; end: number }> = [];
	let expectsCommand = true;
	let expectsRedirectionTarget = false;
	for (const token of tokens) {
		if (token.kind === "newline" || (token.kind === "operator" && SHELL_LIST_OPERATORS.has(token.value))) {
			expectsCommand = true;
			expectsRedirectionTarget = false;
			continue;
		}
		if (token.kind === "operator") {
			if (token.value === "!") continue;
			expectsRedirectionTarget = true;
			continue;
		}
		if (expectsRedirectionTarget) {
			expectsRedirectionTarget = false;
			continue;
		}
		if (!expectsCommand || /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(token.value)) continue;
		if (SHELL_CONTROL_WORDS.has(token.value) || token.value.startsWith("-")) return [];
		ranges.push({ start: token.start, end: token.end });
		expectsCommand = false;
	}
	return ranges;
}

/** Highlight Bash syntax, with a conservative command-name overlay for arbitrary executables. */
export function highlightShellCommand(command: string, baseColor: ThemeColor = "toolTitle"): string[] {
	try {
		return highlight(command, {
			language: "bash",
			ignoreIllegals: true,
			styleOverlays: findShellCommandRanges(command).map(({ start, end }) => ({
				start,
				end,
				formatter: (text) => theme.fg("syntaxFunction", text),
			})),
			theme: {
				...getCliHighlightTheme(theme),
				default: (text) => theme.fg(baseColor, text),
			},
		}).split("\n");
	} catch {
		return command.split("\n").map((line) => theme.fg(baseColor, line));
	}
}

export function getMarkdownTheme(): MarkdownTheme {
	return {
		heading: (text: string) => theme.fg("mdHeading", text),
		link: (text: string) => theme.fg("mdLink", text),
		linkUrl: (text: string) => theme.fg("mdLinkUrl", text),
		code: (text: string) => theme.fg("mdCode", text),
		codeBlock: (text: string) => theme.fg("mdCodeBlock", text),
		codeBlockBorder: (text: string) => theme.fg("mdCodeBlockBorder", text),
		quote: (text: string) => theme.fg("mdQuote", text),
		quoteBorder: (text: string) => theme.fg("mdQuoteBorder", text),
		hr: (text: string) => theme.fg("mdHr", text),
		listBullet: (text: string) => theme.fg("mdListBullet", text),
		bold: (text: string) => theme.bold(text),
		italic: (text: string) => theme.italic(text),
		underline: (text: string) => theme.underline(text),
		strikethrough: (text: string) => chalk.strikethrough(text),
		highlightCode: (code: string, lang?: string): string[] => {
			// Validate language before highlighting to avoid stderr spam from cli-highlight
			const validLang = lang && supportsLanguage(lang) ? lang : undefined;
			// Skip highlighting when no valid language is specified. cli-highlight's
			// auto-detection is unreliable and can misidentify prose as AppleScript,
			// LiveCodeServer, etc., coloring random English words as keywords.
			if (!validLang) {
				return code.split("\n").map((line) => theme.fg("mdCodeBlock", line));
			}
			const opts = {
				language: validLang,
				ignoreIllegals: true,
				theme: getCliHighlightTheme(theme),
			};
			try {
				return highlight(code, opts).split("\n");
			} catch {
				return code.split("\n").map((line) => theme.fg("mdCodeBlock", line));
			}
		},
	};
}

export function getSelectListTheme(): SelectListTheme {
	return {
		selectedPrefix: (text: string) => theme.fg("accent", text),
		selectedText: (text: string) => theme.fg("accent", text),
		selectedRow: (text: string) => theme.bg("selectedBg", text),
		description: (text: string) => theme.fg("muted", text),
		scrollInfo: (text: string) => theme.fg("muted", text),
		noMatch: (text: string) => theme.fg("muted", text),
	};
}

export function getEditorTheme(): EditorTheme {
	return {
		borderColor: (text: string) => theme.fg("borderMuted", text),
		selectList: getSelectListTheme(),
		placeholder: (text: string) => theme.fg("dim", text),
	};
}

export function getSettingsListTheme(): SettingsListTheme {
	return {
		label: (text: string, selected: boolean) => (selected ? theme.fg("accent", text) : text),
		value: (text: string, selected: boolean) => (selected ? theme.fg("accent", text) : theme.fg("muted", text)),
		selectedRow: (text: string) => theme.bg("selectedBg", text),
		description: (text: string) => theme.fg("dim", text),
		cursor: theme.fg("accent", "→ "),
		hint: (text: string) => theme.fg("dim", text),
		section: (text: string) => theme.bold(theme.fg("muted", text)),
		button: (label: string, key?: string) => {
			const inner = key ? `${theme.fg("text", label)} ${theme.fg("muted", key)}` : theme.fg("text", label);
			return theme.bg("userMessageBg", ` ${inner} `);
		},
		buttonHover: (text: string) => theme.bg("selectedBg", theme.fg("accent", text)),
	};
}
