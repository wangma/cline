import type { CommandSegment, Redirection, ShellAnalysis } from "./types";

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const MAX_COMMAND_LENGTH = 16_000;

const ELEVATING_WRAPPERS = new Set(["sudo", "doas", "pkexec", "runas", "su"]);
const NON_ELEVATING_WRAPPERS = new Set([
	"command",
	"builtin",
	"nohup",
	"setsid",
	"nice",
	"stdbuf",
	"time",
	"unbuffer",
]);
const OPAQUE_WRAPPERS = new Set([
	"xargs",
	"watch",
	"parallel",
	"eval",
	"exec",
	"source",
	".",
]);
const SHELL_KEYWORDS = new Set([
	"if",
	"then",
	"else",
	"elif",
	"fi",
	"while",
	"until",
	"do",
	"done",
	"for",
	"case",
	"esac",
	"in",
	"select",
	"function",
	"coproc",
	"!",
	"{",
	"}",
]);

const SUDO_OPTIONS_WITH_VALUE = new Set([
	"-u",
	"-g",
	"-h",
	"-p",
	"-r",
	"-t",
	"-U",
	"-C",
	"-D",
	"-R",
	"-T",
	"--user",
	"--group",
	"--host",
	"--prompt",
	"--role",
	"--type",
	"--other-user",
	"--close-from",
	"--chdir",
	"--chroot",
	"--command-timeout",
]);
const WRAPPER_OPTIONS_WITH_VALUE: Record<string, Set<string>> = {
	env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
	nice: new Set(["-n", "--adjustment"]),
	stdbuf: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]),
	time: new Set(["-f", "--format", "-o", "--output"]),
	xargs: new Set([
		"-I",
		"-L",
		"-n",
		"-P",
		"-d",
		"-E",
		"-s",
		"-a",
		"--replace",
		"--max-lines",
		"--max-args",
		"--max-procs",
		"--delimiter",
		"--eof",
		"--max-chars",
		"--arg-file",
	]),
	watch: new Set(["-n", "--interval", "--differences"]),
	parallel: new Set(["-j", "--jobs", "-S", "--sshlogin"]),
};

export function normalizeExecutable(word: string): string {
	const base = word.replace(/["']/g, "").split(/[/\\]/).pop() ?? word;
	return base.toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/i, "");
}

export function hasPathSeparator(word: string): boolean {
	return /[/\\]/.test(word);
}

export function normalizeCommandText(raw: string): string {
	return raw.trim().replace(/\s+/g, " ").slice(0, 500);
}

type RawToken =
	| { kind: "word"; value: string; glob: boolean }
	| { kind: "op"; value: string }
	| { kind: "redir"; op: string };

interface TokenizeFlags {
	hasSubshell: boolean;
	hasCommandSubstitution: boolean;
	hasHereDoc: boolean;
	hasGlob: boolean;
	errors: string[];
}

function extractBalanced(
	raw: string,
	openIndex: number,
	errors: string[],
): { end: number } {
	let depth = 0;
	let quote: "'" | '"' | null = null;
	for (let i = openIndex; i < raw.length; i += 1) {
		const ch = raw[i];
		if (quote === "'") {
			if (ch === "'") quote = null;
			continue;
		}
		if (quote === '"') {
			if (ch === "\\") {
				i += 1;
				continue;
			}
			if (ch === '"') quote = null;
			continue;
		}
		if (ch === "\\") {
			i += 1;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === "(") {
			depth += 1;
			continue;
		}
		if (ch === ")") {
			depth -= 1;
			if (depth === 0) return { end: i + 1 };
		}
	}
	errors.push("unbalanced parentheses in command substitution");
	return { end: raw.length };
}

function redirectionWrites(op: string, target: string | undefined): boolean {
	const cleanTarget = target?.trim() ?? "";
	if (op.startsWith("<<") || op === "<") return false;
	if (op === "<>") return true;
	if (op.endsWith("&") && /^(\d+|-)$/.test(cleanTarget)) return false;
	return op.includes(">");
}

function tokenize(raw: string, flags: TokenizeFlags): RawToken[] {
	const tokens: RawToken[] = [];
	let current = "";
	let started = false;
	let glob = false;
	let index = 0;

	const pushWord = () => {
		if (!started) return;
		tokens.push({ kind: "word", value: current, glob });
		current = "";
		started = false;
		glob = false;
	};
	const pushOp = (value: string) => {
		pushWord();
		tokens.push({ kind: "op", value });
	};
	const pushRedir = (op: string) => {
		pushWord();
		tokens.push({ kind: "redir", op });
	};

	while (index < raw.length) {
		const ch = raw[index];

		if (ch === "'") {
			const end = raw.indexOf("'", index + 1);
			if (end === -1) {
				flags.errors.push("unterminated single quote");
				current += raw.slice(index + 1);
				started = true;
				index = raw.length;
				break;
			}
			current += raw.slice(index + 1, end);
			started = true;
			index = end + 1;
			continue;
		}

		if (ch === '"') {
			started = true;
			index += 1;
			let closed = false;
			while (index < raw.length) {
				const inner = raw[index];
				if (inner === '"') {
					closed = true;
					index += 1;
					break;
				}
				if (inner === "\\" && index + 1 < raw.length) {
					const next = raw[index + 1];
					if (next === "\n") {
						index += 2;
						continue;
					}
					if ('"\\$`'.includes(next)) {
						current += next;
						index += 2;
						continue;
					}
				}
				if (inner === "$" && raw[index + 1] === "(") {
					flags.hasCommandSubstitution = true;
					const balanced = extractBalanced(raw, index + 1, flags.errors);
					current += raw.slice(index, balanced.end);
					index = balanced.end;
					continue;
				}
				if (inner === "`") {
					flags.hasCommandSubstitution = true;
					const end = raw.indexOf("`", index + 1);
					if (end === -1) flags.errors.push("unterminated backtick");
					const stop = end === -1 ? raw.length : end + 1;
					current += raw.slice(index, stop);
					index = stop;
					continue;
				}
				current += inner;
				index += 1;
			}
			if (!closed) flags.errors.push("unterminated double quote");
			continue;
		}

		if (ch === "\\") {
			const next = raw[index + 1];
			if (next === undefined) {
				flags.errors.push("dangling escape");
				index += 1;
				continue;
			}
			if (next === "\n") {
				index += 2;
				continue;
			}
			current += next;
			started = true;
			index += 2;
			continue;
		}

		if (ch === "$" && raw[index + 1] === "(") {
			flags.hasCommandSubstitution = true;
			const balanced = extractBalanced(raw, index + 1, flags.errors);
			current += raw.slice(index, balanced.end);
			started = true;
			index = balanced.end;
			continue;
		}

		if (ch === "`") {
			flags.hasCommandSubstitution = true;
			const end = raw.indexOf("`", index + 1);
			if (end === -1) flags.errors.push("unterminated backtick");
			const stop = end === -1 ? raw.length : end + 1;
			current += raw.slice(index, stop);
			started = true;
			index = stop;
			continue;
		}

		if (ch === "#" && !started) {
			const nextLine = raw.indexOf("\n", index);
			if (nextLine === -1) break;
			index = nextLine;
			continue;
		}

		if (ch === " " || ch === "\t") {
			pushWord();
			index += 1;
			continue;
		}

		if (ch === "\n" || ch === "\r") {
			pushOp(";");
			index += 1;
			continue;
		}

		// Process substitution: <(cmd) or >(cmd)
		if ((ch === "<" || ch === ">") && raw[index + 1] === "(") {
			flags.hasCommandSubstitution = true;
			const balanced = extractBalanced(raw, index + 1, flags.errors);
			current += raw.slice(index, balanced.end);
			started = true;
			index = balanced.end;
			continue;
		}

		// Heredoc: <<EOF / <<-EOF / <<<"word"
		if (ch === "<" && raw[index + 1] === "<") {
			if (raw[index + 2] === "<") {
				pushRedir("<<<");
				index += 3;
				continue;
			}
			flags.hasHereDoc = true;
			const stripTabs = raw[index + 2] === "-";
			let cursor = index + (stripTabs ? 3 : 2);
			while (raw[cursor] === " " || raw[cursor] === "\t") cursor += 1;
			let delimiter = "";
			while (cursor < raw.length && !/\s/.test(raw[cursor])) {
				const c = raw[cursor];
				if (c === "'" || c === '"') {
					const endQuote = raw.indexOf(c, cursor + 1);
					if (endQuote === -1) {
						flags.errors.push("unterminated heredoc delimiter");
						delimiter += raw.slice(cursor + 1);
						cursor = raw.length;
						break;
					}
					delimiter += raw.slice(cursor + 1, endQuote);
					cursor = endQuote + 1;
					continue;
				}
				if (c === "\\") {
					delimiter += raw[cursor + 1] ?? "";
					cursor += 2;
					continue;
				}
				delimiter += c;
				cursor += 1;
			}
			pushRedir("<<");
			tokens.push({ kind: "word", value: delimiter, glob: false });
			const lineEnd = raw.indexOf("\n", cursor);
			if (lineEnd === -1) {
				flags.errors.push("unterminated heredoc");
				index = raw.length;
				continue;
			}
			let scan = lineEnd + 1;
			let found = false;
			while (scan <= raw.length) {
				const nextBreak = raw.indexOf("\n", scan);
				const end = nextBreak === -1 ? raw.length : nextBreak;
				let line = raw.slice(scan, end);
				if (stripTabs) line = line.replace(/^\t+/, "");
				if (line.trim() === delimiter) {
					found = true;
					index = nextBreak === -1 ? raw.length : nextBreak + 1;
					break;
				}
				if (nextBreak === -1) break;
				scan = nextBreak + 1;
			}
			if (!found) {
				flags.errors.push("unterminated heredoc");
				index = raw.length;
			}
			continue;
		}

		if (raw.startsWith("&&", index)) {
			pushOp("&&");
			index += 2;
			continue;
		}
		if (raw.startsWith("||", index)) {
			pushOp("||");
			index += 2;
			continue;
		}
		if (raw.startsWith("|&", index) || ch === "|") {
			pushOp("|");
			index += raw.startsWith("|&", index) ? 2 : 1;
			continue;
		}

		// File-descriptor-prefixed redirections such as 2> err.log or 2>&1.
		const fdMatch = /^(\d+)(>>|>\||>&|>|<&|<<|<<<|<)/.exec(
			raw.slice(index),
		);
		if (fdMatch && !started && ch !== "<" && ch !== ">") {
			pushRedir(`${fdMatch[1]}${fdMatch[2]}`);
			index += fdMatch[0].length;
			continue;
		}
		if (raw.startsWith("&>>", index) || raw.startsWith("&>", index)) {
			const op = raw.startsWith("&>>", index) ? "&>>" : "&>";
			pushRedir(op);
			index += op.length;
			continue;
		}
		if (ch === ">") {
			if (raw.startsWith(">>", index)) {
				pushRedir(">>");
				index += 2;
			} else if (raw.startsWith(">|", index)) {
				pushRedir(">|");
				index += 2;
			} else if (raw.startsWith(">&", index)) {
				pushRedir(">&");
				index += 2;
			} else {
				pushRedir(">");
				index += 1;
			}
			continue;
		}
		if (ch === "<") {
			if (raw.startsWith("<&", index)) {
				pushRedir("<&");
				index += 2;
			} else if (raw.startsWith("<>", index)) {
				pushRedir("<>");
				index += 2;
			} else {
				pushRedir("<");
				index += 1;
			}
			continue;
		}

		if (ch === ";") {
			pushOp(";");
			index += raw[index + 1] === ";" ? 2 : 1;
			continue;
		}
		if (ch === "&") {
			pushOp("&");
			index += 1;
			continue;
		}
		if (ch === "(" || ch === ")") {
			flags.hasSubshell = true;
			pushOp(";");
			index += 1;
			continue;
		}

		if (ch === "*" || ch === "?") {
			glob = true;
			flags.hasGlob = true;
		}
		current += ch;
		started = true;
		index += 1;
	}

	pushWord();
	return tokens;
}

function skipOptions(
	words: string[],
	optionsWithValue: Set<string>,
	allowEnvAssignments = false,
): void {
	while (words.length > 0) {
		const word = words[0];
		if (allowEnvAssignments && ENV_ASSIGNMENT.test(word)) {
			words.shift();
			continue;
		}
		if (!word.startsWith("-") || word === "-") break;
		words.shift();
		if (word === "--") break;
		if (optionsWithValue.has(word) && words.length > 0) {
			words.shift();
		}
	}
}

function buildSegment(
	raw: string,
	rawWords: string[],
	redirections: Redirection[],
	hasGlob: boolean,
): { segment: CommandSegment; keyword?: string } {
	let words = [...rawWords];
	const wrappers: string[] = [];
	const envAssignments: string[] = [];
	let elevated = false;
	let complex = false;
	let keyword: string | undefined;

	while (words.length > 0 && ENV_ASSIGNMENT.test(words[0])) {
		envAssignments.push(words.shift() as string);
	}

	let guard = 0;
	while (words.length > 0 && guard < 10) {
		guard += 1;
		const name = normalizeExecutable(words[0]);
		if (ELEVATING_WRAPPERS.has(name)) {
			elevated = true;
			wrappers.push(words.shift() as string);
			if (name === "su") {
				// `su -c 'cmd' user` runs an opaque shell string.
				const commandFlag = words.findIndex(
					(arg) => arg === "-c" || arg === "--command",
				);
				if (commandFlag >= 0 && words[commandFlag + 1]) {
					words = [words[commandFlag + 1]];
					complex = true;
					continue;
				}
			}
			skipOptions(
				words,
				name === "sudo"
					? SUDO_OPTIONS_WITH_VALUE
					: new Set(["-c", "--command"]),
				true,
			);
			continue;
		}
		if (name === "timeout") {
			wrappers.push(words.shift() as string);
			skipOptions(words, new Set(["-s", "--signal", "-k", "--kill-after"]));
			if (words.length > 0) words.shift();
			continue;
		}
		if (NON_ELEVATING_WRAPPERS.has(name)) {
			wrappers.push(words.shift() as string);
			skipOptions(
				words,
				WRAPPER_OPTIONS_WITH_VALUE[name] ?? new Set(),
				name === "env" || name === "command",
			);
			continue;
		}
		if (OPAQUE_WRAPPERS.has(name)) {
			if (
				name === "eval" ||
				name === "exec" ||
				name === "source" ||
				name === "."
			) {
				complex = true;
				break;
			}
			wrappers.push(words.shift() as string);
			skipOptions(words, WRAPPER_OPTIONS_WITH_VALUE[name] ?? new Set());
			complex = true;
			continue;
		}
		break;
	}

	const executable = words[0] ?? "";
	if (executable && SHELL_KEYWORDS.has(executable.toLowerCase())) {
		keyword = executable;
		complex = true;
	}

	return {
		keyword,
		segment: {
			raw: rawWords.join(" ") || raw.trim(),
			executable,
			args: words.slice(1),
			wrappers,
			envAssignments,
			elevated,
			hasGlob,
			redirections,
			complex,
		},
	};
}

/**
 * Lexically decompose a shell command string into simple command segments so
 * the gateway can classify pipelines and chains segment by segment. When the
 * input uses syntax we cannot reason about (command substitution, subshells,
 * heredocs, opaque wrappers) the analysis is flagged `complex` and callers must
 * fail closed (ask AI / ask human).
 */
export function analyzeShell(command: string): ShellAnalysis {
	const raw = (command ?? "").trim();
	const flags: TokenizeFlags = {
		hasSubshell: false,
		hasCommandSubstitution: false,
		hasHereDoc: false,
		hasGlob: false,
		errors: [],
	};

	if (!raw) {
		return {
			raw,
			segments: [],
			hasPipe: false,
			hasChain: false,
			hasSubshell: false,
			hasCommandSubstitution: false,
			hasHereDoc: false,
			hasGlob: false,
			writesFiles: false,
			parseErrors: ["empty command"],
			complex: true,
		};
	}
	if (raw.length > MAX_COMMAND_LENGTH) {
		flags.errors.push("command too long to analyze");
	}

	const tokens = tokenize(raw, flags);
	const segments: CommandSegment[] = [];
	let words: string[] = [];
	let segGlob = false;
	let segRedirs: Redirection[] = [];
	let pendingRedir: string | null = null;
	let hasPipe = false;
	let hasChain = false;
	let writesFiles = false;
	const keywordWarnings: string[] = [];

	const flush = () => {
		if (pendingRedir) {
			flags.errors.push(`redirection "${pendingRedir}" is missing a target`);
			pendingRedir = null;
		}
		if (words.length > 0 || segRedirs.length > 0) {
			const built = buildSegment(raw, words, segRedirs, segGlob);
			if (built.keyword) {
				keywordWarnings.push(`shell keyword "${built.keyword}"`);
			}
			if (built.segment.executable || built.segment.redirections.length > 0) {
				segments.push(built.segment);
			}
		}
		words = [];
		segGlob = false;
		segRedirs = [];
	};

	for (const token of tokens) {
		if (token.kind === "redir") {
			if (pendingRedir) {
				flags.errors.push(
					`redirection "${pendingRedir}" is missing a target`,
				);
			}
			pendingRedir = token.op;
			continue;
		}
		if (token.kind === "word") {
			if (pendingRedir) {
				const redirection: Redirection = {
					op: pendingRedir,
					target: token.value,
					writes: redirectionWrites(pendingRedir, token.value),
				};
				segRedirs.push(redirection);
				if (redirection.writes) writesFiles = true;
				pendingRedir = null;
				continue;
			}
			words.push(token.value);
			if (token.glob) segGlob = true;
			continue;
		}
		if (token.value === "|") hasPipe = true;
		if (token.value === "&&" || token.value === "||" || token.value === "&") {
			hasChain = true;
		}
		flush();
	}
	flush();

	const parseErrors = [...flags.errors];
	for (const warning of keywordWarnings) {
		if (!parseErrors.includes(warning)) parseErrors.push(warning);
	}
	if (segments.length === 0 && parseErrors.length === 0) {
		parseErrors.push("empty command");
	}

	const complex =
		parseErrors.length > 0 ||
		flags.hasSubshell ||
		flags.hasCommandSubstitution ||
		flags.hasHereDoc ||
		segments.some((segment) => segment.complex);

	return {
		raw,
		segments,
		hasPipe,
		hasChain,
		hasSubshell: flags.hasSubshell,
		hasCommandSubstitution: flags.hasCommandSubstitution,
		hasHereDoc: flags.hasHereDoc,
		hasGlob: flags.hasGlob,
		writesFiles,
		parseErrors,
		complex,
	};
}

/** Build an analysis for a structured `{ command, args }` run_commands entry. */
export function analyzeArgvCommand(
	command: string,
	args: string[],
): ShellAnalysis {
	const raw = [command, ...args].join(" ");
	const hasGlob = args.some((arg) => /[*?]/.test(arg));
	const built = buildSegment(raw, [command, ...args], [], hasGlob);
	return {
		raw,
		segments: built.segment.executable ? [built.segment] : [],
		hasPipe: false,
		hasChain: false,
		hasSubshell: false,
		hasCommandSubstitution: false,
		hasHereDoc: false,
		hasGlob,
		writesFiles: false,
		parseErrors: built.segment.executable ? [] : ["empty executable"],
		complex: built.segment.complex || !built.segment.executable,
	};
}
