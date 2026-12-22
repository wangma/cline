import type { WebviewApprovalMode } from "../webview-protocol";

export const APPROVAL_MODES: readonly WebviewApprovalMode[] = [
	"manual",
	"non-command",
	"safe-commands",
	"all-except-risky",
] as const;

export type ApprovalMode = WebviewApprovalMode;

export type ApprovalPolicyDecision = {
	autoApprove: boolean;
	reason: string;
};

export function parseApprovalMode(value: unknown): ApprovalMode | undefined {
	return typeof value === "string" &&
		(APPROVAL_MODES as readonly string[]).includes(value)
		? (value as ApprovalMode)
		: undefined;
}

export type ParsedCommand =
	| { kind: "shell"; command: string }
	| { kind: "argv"; command: string; args: string[] };

type ShellAnalysis =
	| { ok: true; executable: string; args: string[] }
	| { ok: false; reason: string };

const RUN_COMMANDS_TOOL_NAME = "run_commands";
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const SHELL_RESERVED_WORDS = new Set([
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
	"time",
	"{",
	"}"
]);

function parseCommandEntry(entry: unknown): ParsedCommand | null {
	if (typeof entry === "string") {
		return entry.trim() ? { kind: "shell", command: entry } : null;
	}
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
		return null;
	}
	const record = entry as Record<string, unknown>;
	if (typeof record.command !== "string" || !record.command.trim()) {
		return null;
	}
	if ("args" in record && record.args !== undefined) {
		if (
			!Array.isArray(record.args) ||
			record.args.some((arg) => typeof arg !== "string")
		) {
			return null;
		}
		return {
			kind: "argv",
			command: record.command,
			args: record.args as string[]
		};
	}
	return { kind: "argv", command: record.command, args: [] };
}

/**
 * Mirrors the tolerant `run_commands` input normalizer in @cline/core closely
 * enough for approval classification. Returns null when the input cannot be
 * understood, which callers treat as "ask the user" (never auto-approve).
 */
export function extractRunCommands(input: unknown): ParsedCommand[] | null {
	if (typeof input === "string") {
		const entry = parseCommandEntry(input);
		return entry ? [entry] : null;
	}
	if (Array.isArray(input)) {
		const commands: ParsedCommand[] = [];
		for (const item of input) {
			const entry = parseCommandEntry(item);
			if (!entry) return null;
			commands.push(entry);
		}
		return commands.length > 0 ? commands : null;
	}
	if (!input || typeof input !== "object") {
		return null;
	}
	const record = input as Record<string, unknown>;
	if ("commands" in record) {
		const value = record.commands;
		const entries = Array.isArray(value) ? value : [value];
		const commands: ParsedCommand[] = [];
		for (const item of entries) {
			const entry = parseCommandEntry(item);
			if (!entry) return null;
			commands.push(entry);
		}
		return commands.length > 0 ? commands : null;
	}
	if ("command" in record) {
		if ("args" in record && record.args !== undefined) {
			const entry = parseCommandEntry(record);
			return entry ? [entry] : null;
		}
		const entry = parseCommandEntry(record.command);
		return entry ? [entry] : null;
	}
	if (typeof record.cmd === "string") {
		const entry = parseCommandEntry(record.cmd);
		return entry ? [entry] : null;
	}
	const entry = parseCommandEntry(record);
	return entry ? [entry] : null;
}

/**
 * Parse a shell command string only when it has no shell control syntax:
 * no pipes/redirection/chaining/subshells/command substitution/expansions,
 * no environment-assignment prefixes, and no reserved words. Anything more
 * complex is rejected so B/C fall back to asking the phone.
 */
function analyzeShellCommand(command: string): ShellAnalysis {
	const tokens: string[] = [];
	let current = "";
	let tokenStarted = false;
	let quote: "'" | '"' | null = null;
	const pushToken = () => {
		if (!tokenStarted) return;
		tokens.push(current);
		current = "";
		tokenStarted = false;
	};

	for (let index = 0; index < command.length; index += 1) {
		const char = command[index];
		if (quote === "'") {
			if (char === "'") {
				quote = null;
			} else {
				current += char;
			}
			tokenStarted = true;
			continue;
		}
		if (quote === '"') {
			if (char === '"') {
				quote = null;
				tokenStarted = true;
				continue;
			}
			if (char === "\\") {
				const next = command[index + 1];
				if (next === undefined || next === "\n" || next === "\r") {
					return { ok: false, reason: "unterminated shell escape" };
				}
				if ('"\\$`'.includes(next)) {
					current += next;
					index += 1;
				} else {
					current += char;
				}
				tokenStarted = true;
				continue;
			}
			if (char === "$" || char === "`") {
				return { ok: false, reason: "shell expansion in double quotes" };
			}
			current += char;
			tokenStarted = true;
			continue;
		}

		if (char === "'" || char === '"') {
			quote = char;
			tokenStarted = true;
			continue;
		}
		if (char === "\\") {
			const next = command[index + 1];
			if (next === undefined || next === "\n" || next === "\r") {
				return { ok: false, reason: "unterminated shell escape" };
			}
			current += next;
			tokenStarted = true;
			index += 1;
			continue;
		}
		if (char === "$" || char === "`") {
			return {
				ok: false,
				reason: "shell expansion or command substitution"
			};
		}
		if (";|&<>()\n\r{}".includes(char)) {
			return { ok: false, reason: `shell operator \`${char}\`` };
		}
		if (char === " " || char === "\t") {
			pushToken();
			continue;
		}
		if (char === "#" && !tokenStarted) {
			return { ok: false, reason: "shell comment" };
		}
		current += char;
		tokenStarted = true;
	}

	if (quote) {
		return { ok: false, reason: "unterminated quote" };
	}
	pushToken();
	if (tokens.length === 0) {
		return { ok: false, reason: "empty command" };
	}
	if (ENV_ASSIGNMENT.test(tokens[0])) {
		return { ok: false, reason: "environment assignment prefix" };
	}
	const lowered = tokens[0].toLowerCase();
	if (SHELL_RESERVED_WORDS.has(lowered)) {
		return { ok: false, reason: `shell keyword \`${tokens[0]}\`` };
	}
	return {
		ok: true,
		executable: tokens[0],
		args: tokens.slice(1)
	};
}

function inspectCommand(command: ParsedCommand): ShellAnalysis {
	if (command.kind === "argv") {
		if (!command.command.trim()) {
			return { ok: false, reason: "empty executable" };
		}
		return { ok: true, executable: command.command, args: command.args };
	}
	return analyzeShellCommand(command.command);
}

function normalizeExecutable(word: string): string {
	const base = word.replace(/["']/g, "").split(/[/\\]/).pop() ?? word;
	return base.toLowerCase().replace(/\.(exe|cmd|bat|com)$/i, "");
}

function hasPathSeparator(word: string): boolean {
	return /[/\\]/.test(word);
}

// --- Mode B: read-only command allowlist --------------------------------

const SIMPLE_READ_ONLY_COMMANDS = new Set([
	"node",
	"npm",
	"pnpm",
	"yarn",
	"bun",
	"python",
	"python3",
	"ls",
	"pwd",
	"whoami",
	"id",
	"uname",
	"hostname",
	"nproc",
	"arch",
	"groups",
	"uptime",
	"free",
	"df",
	"du",
	"lsblk",
	"lscpu",
	"stat",
	"file",
	"readlink",
	"realpath",
	"cat",
	"head",
	"tail",
	"nl",
	"wc",
	"cut",
	"sort",
	"uniq",
	"tr",
	"rev",
	"fold",
	"column",
	"comm",
	"cmp",
	"diff",
	"grep",
	"egrep",
	"fgrep",
	"rg",
	"find",
	"echo",
	"printf",
	"which",
	"whereis",
	"md5sum",
	"sha1sum",
	"sha256sum",
	"cksum",
	"base64",
	"ps",
	"ss",
	"git"
]);

type ArgGuard = (args: string[]) => string | undefined;

const GIT_SAFE_SUBCOMMANDS = new Set([
	"status",
	"diff",
	"log",
	"show",
	"blame",
	"rev-parse",
	"ls-files",
	"ls-tree",
	"grep",
	"describe",
	"shortlog",
	"show-ref",
	"for-each-ref",
	"name-rev",
	"merge-base",
	"cat-file",
	"count-objects",
	"check-ignore",
	"check-attr",
	"diff-tree",
	"diff-files",
	"diff-index",
	"whatchanged"
]);

function gitReadOnlyRejection(args: string[]): string | undefined {
	let index = 0;
	while (index < args.length && args[index].startsWith("-")) {
		const arg = args[index];
		if (
			arg === "-c" ||
			arg === "--config-env" ||
			arg.startsWith("--config-env=") ||
			arg === "--exec-path" ||
			arg.startsWith("--exec-path=") ||
			arg === "--paginate" ||
			arg === "-p"
		) {
			return `git option \`${arg}\` can run an external program`;
		}
		if (
			arg === "-C" ||
			arg === "--git-dir" ||
			arg === "--work-tree" ||
			arg === "--namespace"
		) {
			index += 2;
			continue;
		}
		if (arg === "--no-pager" || arg === "-P") {
			index += 1;
			continue;
		}
		return `git global option \`${arg}\` is not allowlisted`;
	}
	const subcommand = args[index]?.toLowerCase();
	if (!subcommand) return "git needs a read-only subcommand";
	const rest = args.slice(index + 1);
	const badOption = rest.find(
		(arg) =>
			arg === "--ext-diff" ||
			arg === "--textconv" ||
			arg === "--output" ||
			arg.startsWith("--output=") ||
			arg === "--open-files-in-pager" ||
			arg.startsWith("--open-files-in-pager=")
	);
	if (badOption) {
		return `git option \`${badOption}\` may write files or run an external program`;
	}
	if (GIT_SAFE_SUBCOMMANDS.has(subcommand)) {
		return undefined;
	}
	if (subcommand === "branch") {
		if (
			rest.some((arg) =>
				/^(-d|-D|-m|-M|-c|-C|-u|--delete|--move|--copy|--set-upstream-to|--unset-upstream|--edit-description)$/.test(
					arg
				)
			)
		) {
			return "git branch mutating option";
		}
		if (rest.some((arg) => !arg.startsWith("-"))) {
			return "git branch with a name mutates branches; only listing is read-only";
		}
		return undefined;
	}
	if (subcommand === "tag") {
		if (
			rest.some((arg) => !arg.startsWith("-")) ||
			rest.some((arg) =>
				/^(-d|-a|-s|-f|-m|-F|-u|--delete|--annotate|--sign|--force)$/.test(arg)
			)
		) {
			return "git tag must be listing-only";
		}
		return undefined;
	}
	if (subcommand === "remote") {
		const action = rest[0];
		if (rest.length === 0 || action === "-v" || action === "--verbose") {
			return rest.length <= 1 ? undefined : "git remote options not allowlisted";
		}
		if (action === "show" || action === "get-url") return undefined;
		return "git remote subcommand is not read-only";
	}
	if (subcommand === "stash") {
		return rest[0] === "list" || rest[0] === "show"
			? undefined
			: "git stash is only read-only with list/show";
	}
	if (subcommand === "worktree") {
		return rest[0] === "list"
			? undefined
			: "git worktree is only read-only with list";
	}
	if (subcommand === "submodule") {
		return rest[0] === "status" || rest[0] === "summary"
			? undefined
			: "git submodule is only read-only with status/summary";
	}
	if (subcommand === "config") {
		const reads = rest.some((arg) =>
			["--get", "--get-all", "--get-regexp", "--list", "-l"].includes(arg)
		);
		const writes = rest.some((arg) =>
			[
				"--add",
				"--replace-all",
				"--unset",
				"--unset-all",
				"--rename-section",
				"--remove-section",
				"-e",
				"--edit"
			].includes(arg)
		);
		return reads && !writes
			? undefined
			: "git config writes unless --get/--list is used";
	}
	return `\`git ${subcommand}\` is not in the read-only allowlist`;
}

const versionOnly =
	(allowed: string[]): ArgGuard =>
	(args) =>
		args.length === 1 && allowed.includes(args[0])
			? undefined
			: `only ${allowed.join("/")} is allowed for this executable`;

const READ_ONLY_ARG_GUARDS: Record<string, ArgGuard> = {
	sort: (args) =>
		args.some(
			(arg) =>
				/^-[A-Za-z]*o/.test(arg) ||
				arg === "--output" ||
				arg.startsWith("--output=") ||
				arg === "--compress-program" ||
				arg.startsWith("--compress-program=")
		)
			? "sort output/compress options can write files or run a program"
			: undefined,
	rg: (args) =>
		args.some(
			(arg) =>
				arg === "--pre" ||
				arg.startsWith("--pre=") ||
				arg === "--pre-glob" ||
				arg.startsWith("--pre-glob=") ||
				arg === "--hostname-bin" ||
				arg.startsWith("--hostname-bin=") ||
				arg === "-z" ||
				arg === "--search-zip"
		)
			? "rg preprocessor/compression options can run an external program"
			: undefined,
	find: (args) =>
		args.some((arg) =>
			[
				"-delete",
				"-exec",
				"-execdir",
				"-ok",
				"-okdir",
				"-fprint",
				"-fprint0",
				"-fprintf",
				"-fls"
			].includes(arg)
		)
			? "find action flags can delete, write, or execute"
			: undefined,
	git: gitReadOnlyRejection,
	node: versionOnly(["--version", "-v"]),
	npm: versionOnly(["--version", "-v"]),
	pnpm: versionOnly(["--version", "-v"]),
	yarn: versionOnly(["--version", "-v"]),
	bun: versionOnly(["--version", "-v"]),
	python: versionOnly(["--version", "-V"]),
	python3: versionOnly(["--version", "-V"])
};

export function readOnlyRejection(command: ParsedCommand): string | undefined {
	const analysis = inspectCommand(command);
	if (!analysis.ok) return analysis.reason;
	if (hasPathSeparator(analysis.executable)) {
		return `executable path \`${analysis.executable}\` is not allowlisted`;
	}
	const name = normalizeExecutable(analysis.executable);
	const guard = READ_ONLY_ARG_GUARDS[name];
	if (guard) {
		const rejection = guard(analysis.args);
		if (rejection) return rejection;
	}
	return SIMPLE_READ_ONLY_COMMANDS.has(name)
		? undefined
		: `\`${name}\` is not in the read-only allowlist`;
}

// --- Mode C: risky-command blacklist ------------------------------------

const DANGEROUS_EXECUTABLES = new Set([
	// Deletion / overwrite / rename
	"rm",
	"rmdir",
	"unlink",
	"del",
	"erase",
	"rd",
	"shred",
	"srm",
	"wipe",
	"truncate",
	"mv",
	"move",
	"ren",
	"rename",
	"remove-item",
	"ri",
	"rimraf",
	// Disk / filesystem / partition tools
	"dd",
	"mkswap",
	"swapon",
	"swapoff",
	"fdisk",
	"sfdisk",
	"cfdisk",
	"gdisk",
	"sgdisk",
	"parted",
	"wipefs",
	"diskpart",
	"format",
	// Privilege / shell / opaque execution wrappers
	"sudo",
	"su",
	"doas",
	"runas",
	"pkexec",
	"eval",
	"exec",
	"command",
	"builtin",
	"source",
	".",
	"nohup",
	"setsid",
	"timeout",
	"nice",
	"stdbuf",
	"xargs",
	"parallel",
	"watch",
	"env",
	"ssh",
	"scp",
	"sftp",
	"rsync",
	"npx",
	"bunx",
	"pnpx",
	// Shell interpreters: always ask, even for a script path
	"bash",
	"sh",
	"zsh",
	"fish",
	"dash",
	"ksh",
	"csh",
	"tcsh",
	"ash",
	"mksh",
	"busybox",
	"cmd",
	"powershell",
	"pwsh",
	"wsl",
	"osascript",
	// Permission / ownership changes
	"chmod",
	"chown",
	"chgrp",
	"chattr",
	"setfacl",
	"icacls",
	"takeown",
	// Process / service / scheduled-task control
	"kill",
	"pkill",
	"killall",
	"taskkill",
	"shutdown",
	"reboot",
	"halt",
	"poweroff",
	"init",
	"telinit",
	"systemctl",
	"service",
	"launchctl",
	"crontab",
	"at",
	"atrm",
	// System package managers
	"apt",
	"apt-get",
	"dpkg",
	"yum",
	"dnf",
	"pacman",
	"brew",
	"snap",
	"apk",
	// Text tools that can execute or rewrite files
	"awk",
	"gawk",
	"mawk",
	"nawk"
]);

const INLINE_INTERPRETER_FLAGS: Record<string, string[]> = {
	node: ["-e", "--eval", "-p", "--print"],
	nodejs: ["-e", "--eval", "-p", "--print"],
	bun: ["-e", "--eval", "-p", "--print"],
	deno: ["eval"],
	python: ["-c"],
	python2: ["-c"],
	python3: ["-c"],
	perl: ["-e", "-E"],
	ruby: ["-e"],
	php: ["-r"],
	lua: ["-e"],
	rscript: ["-e"],
	osascript: ["-e"]
};

function firstNonOption(args: string[]): string | undefined {
	return args.find((arg) => !arg.startsWith("-"))?.toLowerCase();
}

function gitRiskyRejection(args: string[]): string | undefined {
	let index = 0;
	while (index < args.length && args[index].startsWith("-")) {
		const arg = args[index];
		if (
			arg === "-c" ||
			arg === "--config-env" ||
			arg.startsWith("--config-env=") ||
			arg === "--exec-path" ||
			arg.startsWith("--exec-path=")
		) {
			return `git option \`${arg}\` can run an external program`;
		}
		if (
			arg === "-C" ||
			arg === "--git-dir" ||
			arg === "--work-tree" ||
			arg === "--namespace" ||
			arg === "--super-prefix"
		) {
			index += 2;
			continue;
		}
		index += 1;
	}
	const subcommand = args[index]?.toLowerCase();
	if (!subcommand) return undefined;
	const rest = args.slice(index + 1);
	if (
		[
			"clean",
			"filter-branch",
			"filter-repo",
			"rm",
			"mv",
			"restore"
		].includes(subcommand)
	) {
		return `git ${subcommand}`;
	}
	if (subcommand === "reset" && rest.some((arg) => arg === "--hard")) {
		return "git reset --hard";
	}
	if (
		subcommand === "checkout" &&
		rest.some((arg) =>
			["--", ".", ":/", "-f", "--force"].includes(arg)
		)
	) {
		return "git checkout discarding working tree changes";
	}
	if (
		subcommand === "branch" &&
		rest.some((arg) =>
			/^(-d|-D|-m|-M|-c|-C|--delete|--move|--copy)$/.test(arg)
		)
	) {
		return "git branch delete/move/copy";
	}
	if (
		subcommand === "tag" &&
		rest.some((arg) => /^(-d|--delete)$/.test(arg))
	) {
		return "git tag delete";
	}
	if (
		subcommand === "push" &&
		rest.some(
			(arg) =>
				arg === "-f" ||
				arg === "--force" ||
				arg.startsWith("--force-with-lease") ||
				arg === "--delete" ||
				arg === "-d" ||
				arg === "--mirror" ||
				arg === "--prune"
		)
	) {
		return "force/delete git push";
	}
	if (
		subcommand === "stash" &&
		["drop", "clear"].includes(rest[0]?.toLowerCase() ?? "")
	) {
		return `git stash ${rest[0]}`;
	}
	if (
		subcommand === "reflog" &&
		rest.some((arg) => arg.toLowerCase() === "expire")
	) {
		return "git reflog expire";
	}
	if (
		subcommand === "gc" &&
		rest.some(
			(arg) =>
				arg === "--prune=now" ||
				arg === "--prune=all" ||
				arg.startsWith("--prune=")
		)
	) {
		return "git gc prune";
	}
	if (
		subcommand === "update-ref" &&
		rest.some((arg) => arg === "-d")
	) {
		return "git update-ref -d";
	}
	if (
		subcommand === "worktree" &&
		["remove", "prune"].includes(rest[0]?.toLowerCase() ?? "")
	) {
		return `git worktree ${rest[0]}`;
	}
	if (
		subcommand === "submodule" &&
		rest[0]?.toLowerCase() === "deinit"
	) {
		return "git submodule deinit";
	}
	if (
		subcommand === "remote" &&
		["remove", "rm", "prune"].includes(rest[0]?.toLowerCase() ?? "")
	) {
		return `git remote ${rest[0]}`;
	}
	if (
		subcommand === "config" &&
		rest.some((arg) =>
			["--unset", "--unset-all", "--remove-section", "--rename-section"].includes(
				arg
			)
		)
	) {
		return "git config destructive option";
	}
	return undefined;
}

function hasInlineInterpreterFlag(name: string, args: string[]): boolean {
	const flags = INLINE_INTERPRETER_FLAGS[name];
	if (!flags) return false;
	return args.some((arg) =>
		flags.some((flag) => {
			if (flag.startsWith("--")) {
				return arg === flag || arg.startsWith(`${flag}=`);
			}
			if (arg === flag) return true;
			// Combined short flags such as `perl -ne`, `python3 -uc`, `ruby -pe`.
			return (
				flag.length === 2 &&
				arg.startsWith("-") &&
				!arg.startsWith("--") &&
				arg.length > 2 &&
				arg.slice(1).includes(flag[1])
			);
		})
	);
}

export function dangerousRejection(command: ParsedCommand): string | undefined {
	const analysis = inspectCommand(command);
	if (!analysis.ok) return analysis.reason;
	const name = normalizeExecutable(analysis.executable);
	if (!name) return "empty executable";
	const args = analysis.args;

	if (DANGEROUS_EXECUTABLES.has(name) || /^mkfs(\.|$)/.test(name)) {
		return `\`${name}\` is a dangerous command`;
	}
	if (hasInlineInterpreterFlag(name, args)) {
		return `${name} with inline code can do anything`;
	}
	if (name === "git") {
		const rejection = gitRiskyRejection(args);
		if (rejection) return rejection;
	}
	if (name === "find") {
		const action = args.find((arg) =>
			[
				"-delete",
				"-exec",
				"-execdir",
				"-ok",
				"-okdir",
				"-fprint",
				"-fprint0",
				"-fprintf",
				"-fls"
			].includes(arg)
		);
		if (action) return `find ${action} can delete, write, or execute`;
	}
	if (name === "sed" || name === "gsed") {
		if (
			args.some(
				(arg) => /^-[A-Za-z]*i/.test(arg) || arg.startsWith("--in-place")
			)
		) {
			return "sed in-place edit";
		}
	}
	if (name === "tar") {
		if (
			args.some(
				(arg) =>
					arg === "--delete" ||
					arg === "--extract" ||
					arg === "--create" ||
					arg === "--append" ||
					arg === "--update" ||
					arg.startsWith("--checkpoint-action") ||
					arg.startsWith("--use-compress-program") ||
					arg.startsWith("--to-command") ||
					(/^-[A-Za-z]*[xcruA]/.test(arg) && !arg.startsWith("--"))
			)
		) {
			return "tar write/extract/execute option";
		}
	}
	if (name === "curl") {
		if (
			args.some(
				(arg) =>
					(/^-[A-Za-z]*[oOT]/.test(arg) && !arg.startsWith("--")) ||
					arg.startsWith("--output") ||
					arg.startsWith("--remote-name") ||
					arg.startsWith("--upload-file")
			)
		) {
			return "curl file write/upload option";
		}
	}
	if (name === "wget") {
		const readOnly = args.some(
			(arg, index) =>
				arg === "--spider" ||
				/^-[A-Za-z]*O-$/.test(arg) ||
				arg === "--output-document=-" ||
				(arg === "-O" && args[index + 1] === "-")
		);
		if (!readOnly) return "wget downloads files";
	}
	const subcommand = firstNonOption(args);
	if (["npm", "pnpm", "yarn", "bun"].includes(name)) {
		const action = args
			.map((arg) => arg.toLowerCase())
			.find((arg) =>
				["publish", "unpublish", "exec", "dlx"].includes(arg)
			);
		if (action) {
			return `${name} ${action} runs/publishes code`;
		}
		if (name === "bun" && args[0]?.toLowerCase() === "x") {
			return "bun x runs a package binary";
		}
	}
	if (["pip", "pip3", "uv"].includes(name) && subcommand === "uninstall") {
		return `${name} uninstall`;
	}
	if (["pip", "pip3"].includes(name) && args.includes("uninstall")) {
		return `${name} uninstall`;
	}
	if (name === "cargo" && ["publish", "uninstall"].includes(subcommand ?? "")) {
		return `cargo ${subcommand}`;
	}
	if (["python", "python2", "python3"].includes(name)) {
		const moduleIndex = args.indexOf("-m");
		if (moduleIndex >= 0 && args[moduleIndex + 1] === "pip") {
			const action = args.slice(moduleIndex + 2).find((arg) => !arg.startsWith("-"));
			if (action === "uninstall") return "python -m pip uninstall";
		}
	}
	if (["docker", "podman", "kubectl", "helm"].includes(name)) {
		const destructive = args.find((arg) =>
			["rm", "rmi", "prune", "delete", "uninstall", "down", "kill"].includes(
				arg.toLowerCase()
			)
		);
		if (destructive) return `${name} ${destructive} can delete resources`;
	}
	if (name === "reg" && subcommand === "delete") {
		return "reg delete";
	}
	return undefined;
}

export function shouldAutoApproveTool(
	mode: ApprovalMode,
	toolName: string,
	input: unknown
): ApprovalPolicyDecision {
	if (mode === "manual") {
		return { autoApprove: false, reason: "manual approval mode" };
	}
	if (toolName !== RUN_COMMANDS_TOOL_NAME) {
		return {
			autoApprove: true,
			reason: `non-command tool auto-approved (${mode})`
		};
	}
	if (mode === "non-command") {
		return {
			autoApprove: false,
			reason: "run_commands still requires approval in non-command mode"
		};
	}
	const commands = extractRunCommands(input);
	if (!commands) {
		return {
			autoApprove: false,
			reason: "run_commands input could not be classified"
		};
	}
	for (const command of commands) {
		const rejection =
			mode === "safe-commands"
				? readOnlyRejection(command)
				: dangerousRejection(command);
		if (rejection) {
			return {
				autoApprove: false,
				reason: `needs approval: ${rejection}`
			};
		}
	}
	return {
		autoApprove: true,
		reason:
			mode === "safe-commands"
				? "all commands are read-only (safe-commands)"
				: "no dangerous command detected (all-except-risky)"
	};
}





