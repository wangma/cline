import { type ParsedCommand, readOnlyRejection } from "../approval-policy";
import {
	isCatastrophicPath,
	isDevicePath,
	isPathInside,
	looksLikePathArgument,
	resolveUserPath,
} from "./paths";
import {
	analyzeArgvCommand,
	analyzeShell,
	hasPathSeparator,
	normalizeExecutable,
} from "./shell";
import type {
	CommandClassification,
	CommandSegment,
	GatewayConstraint,
	GatewayContext,
	RiskLevel,
	ShellAnalysis,
} from "./types";
import { RISK_LEVEL_ORDER } from "./types";

const DELETE_COMMANDS = new Set([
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
	"remove-item",
	"ri",
	"rimraf",
]);
const MOVE_COMMANDS = new Set(["mv", "move", "ren", "rename", "move-item"]);
const WRITE_COMMANDS = new Set([
	"mkdir",
	"md",
	"touch",
	"cp",
	"copy",
	"copy-item",
	"ln",
	"mklink",
	"new-item",
	"ni",
	"install",
	"tee",
]);
const PERMISSION_COMMANDS = new Set([
	"chmod",
	"chown",
	"chgrp",
	"chattr",
	"setfacl",
	"icacls",
	"takeown",
]);
const DISK_DESTROY_COMMANDS = new Set([
	"dd",
	"wipefs",
	"fdisk",
	"sfdisk",
	"cfdisk",
	"gdisk",
	"sgdisk",
	"parted",
	"diskpart",
	"format",
	"mkswap",
]);
const SYSTEM_PACKAGE_MANAGERS = new Set([
	"apt",
	"apt-get",
	"aptitude",
	"dpkg",
	"yum",
	"dnf",
	"rpm",
	"pacman",
	"brew",
	"snap",
	"apk",
	"zypper",
	"winget",
	"choco",
	"scoop",
]);
const PACKAGE_RUNNERS = new Set(["npx", "bunx", "pnpx"]);
const NETWORK_COMMANDS = new Set([
	"curl",
	"wget",
	"http",
	"https",
	"httpie",
	"xh",
	"invoke-webrequest",
	"iwr",
	"invoke-restmethod",
	"irm",
	"start-bitstransfer",
]);
const REMOTE_COMMANDS = new Set([
	"ssh",
	"scp",
	"sftp",
	"mosh",
	"telnet",
	"nc",
	"ncat",
	"netcat",
	"socat",
	"ftp",
	"tftp",
	"rsync",
]);
const PROCESS_COMMANDS = new Set([
	"kill",
	"pkill",
	"killall",
	"taskkill",
	"stop-process",
	"spps",
]);
const POWER_COMMANDS = new Set([
	"shutdown",
	"reboot",
	"halt",
	"poweroff",
	"init",
	"telinit",
]);
const SERVICE_COMMANDS = new Set([
	"systemctl",
	"service",
	"launchctl",
	"sc",
	"rc-service",
]);
const SYSTEM_CONTROL_COMMANDS = new Set([
	"mount",
	"umount",
	"swapon",
	"modprobe",
	"insmod",
	"rmmod",
	"sysctl",
	"hostnamectl",
	"timedatectl",
	"localectl",
	"usermod",
	"useradd",
	"adduser",
	"userdel",
	"passwd",
	"chage",
	"visudo",
	"groupadd",
	"groupmod",
	"groupdel",
	"setenforce",
	"ufw",
	"iptables",
	"ip6tables",
	"nft",
	"firewall-cmd",
	"netsh",
	"set-executionpolicy",
	"dd",
	"crontab",
	"schtasks",
	"reg",
	"regedit",
]);
const SHELL_INTERPRETERS = new Set([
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
]);
const INTERPRETER_SCRIPTS = new Set([
	"node",
	"nodejs",
	"bun",
	"deno",
	"python",
	"python2",
	"python3",
	"perl",
	"ruby",
	"php",
	"lua",
	"rscript",
	"tsx",
	"ts-node",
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
	osascript: ["-e"],
};
const BUILD_TOOLS = new Set([
	"make",
	"gmake",
	"cmake",
	"ninja",
	"meson",
	"gcc",
	"g++",
	"cc",
	"c++",
	"clang",
	"clang++",
	"rustc",
	"javac",
	"mvn",
	"mvnw",
	"gradle",
	"gradlew",
	"dotnet",
	"msbuild",
	"bazel",
	"buck2",
	"ant",
	"tsc",
	"esbuild",
	"vite",
	"webpack",
	"rollup",
	"turbo",
	"nx",
	"pytest",
	"jest",
	"vitest",
	"mocha",
	"eslint",
	"prettier",
	"biome",
	"ruff",
	"black",
	"flake8",
	"mypy",
	"configure",
]);
const CONTAINER_COMMANDS = new Set([
	"docker",
	"podman",
	"nerdctl",
	"kubectl",
	"helm",
	"minikube",
	"kind",
]);
const GH_CLI = new Set(["gh", "glab"]);
const SUSPICIOUS_ENV_NAMES = new Set([
	"LD_PRELOAD",
	"LD_LIBRARY_PATH",
	"DYLD_INSERT_LIBRARIES",
	"DYLD_LIBRARY_PATH",
	"NODE_OPTIONS",
	"BASH_ENV",
	"ENV",
	"PYTHONSTARTUP",
	"PERL5OPT",
	"RUBYOPT",
	"GIT_EXTERNAL_DIFF",
	"GIT_SSH_COMMAND",
	"GIT_SSH",
	"SSH_ASKPASS",
	"PROMPT_COMMAND",
]);

const SECRET_PATH_PATTERNS: RegExp[] = [
	/(^|[/\\])\.ssh([/\\]|$)/i,
	/(^|[/\\])id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
	/(^|[/\\])\.aws([/\\]|$)/i,
	/(^|[/\\])\.azure([/\\]|$)/i,
	/(^|[/\\])\.config[/\\]gcloud([/\\]|$)/i,
	/(^|[/\\])\.kube[/\\]config$/i,
	/(^|[/\\])\.docker[/\\]config\.json$/i,
	/(^|[/\\])\.git-credentials$/i,
	/(^|[/\\])\.netrc$|(^|[/\\])_netrc$/i,
	/(^|[/\\])\.pgpass$/i,
	/(^|[/\\])\.(?:bash|zsh|sh|fish)_history$/i,
	/(^|[/\\])\.history$/i,
	/^\/etc\/(shadow|gshadow)$/i,
	/(?:^|[/\\])secrets?\.(env|json|ya?ml|txt)$/i,
	/(?:^|[/\\])credentials\.json$/i,
	/(?:^|[/\\])service-account[^/\\]*\.json$/i,
	/\.(pem|key|p12|pfx|keystore)$/i,
	/(?:^|[/\\])pc\.env$/i,
	/(?:^|[/\\])\.env(\.[^/\\]+)?$/i,
];

const STARTUP_PATH_PATTERN =
	/(^|[/\\])(\.bashrc|\.bash_profile|\.profile|\.zshrc|\.zprofile|\.zshenv|\.config[/\\]autostart|\.config[/\\]systemd[/\\]user|\.config[/\\]init|etc[/\\]systemd|etc[/\\]cron|etc[/\\]crontab|etc[/\\]rc\.local|etc[/\\]profile|etc[/\\]profile\.d|Library[/\\]LaunchAgents|Library[/\\]LaunchDaemons|AppData[/\\]Roaming[/\\]Microsoft[/\\]Windows[/\\]Start Menu)([/\\]|$)/i;

const SECURITY_DISABLE_PATTERNS: RegExp[] = [
	/\bufw\s+(disable|reset)\b/i,
	/\bsetenforce\s+0\b/i,
	/\bsetenforce\s+permissive\b/i,
	/\biptables\s+(-F|--flush)\b/i,
	/\biptables\s+-P\s+\S+\s+ACCEPT\b/i,
	/\bnft\s+flush\b/i,
	/\bsystemctl\s+(stop|disable|mask)\s+(ufw|firewalld|apparmor|auditd|iptables|nftables|fail2ban|clamav|crowdstrike|mdatp)\b/i,
	/\bnetsh\s+advfirewall\s+set\b.*\bstate\s+off\b/i,
	/\bset-mppreference\b.*-disable\w*(realtimemonitoring|behavior|ioav|antispyware)/i,
	/\badd-mppreference\b.*-exclusion/i,
	/\baa-disable\b/i,
	/\bcsrutil\s+disable\b/i,
	/\bspctl\s+--master-disable\b/i,
];

const FORK_BOMB_PATTERNS: RegExp[] = [
	/:\s*\(\s*\)\s*\{/,
	/\|\s*:\s*&\s*;?\s*\}/,
];

function mergeConstraints(
	...groups: Array<GatewayConstraint[] | undefined>
): GatewayConstraint[] {
	const seen = new Set<string>();
	const result: GatewayConstraint[] = [];
	for (const group of groups) {
		for (const constraint of group ?? []) {
			const key = `${constraint.kind}:${constraint.detail}`;
			if (seen.has(key)) continue;
			seen.add(key);
			result.push(constraint);
		}
	}
	return result;
}

function maxRisk(a: RiskLevel, b: RiskLevel): RiskLevel {
	return RISK_LEVEL_ORDER.indexOf(a) >= RISK_LEVEL_ORDER.indexOf(b) ? a : b;
}

function emptyClassification(elevated = false): CommandClassification {
	return {
		level: "L0",
		categories: [],
		reasons: [],
		gray: false,
		requiresHuman: false,
		forbidden: false,
		constraints: [],
		rollback: "",
		networkHosts: [],
		outsideWorkspace: false,
		elevated,
	};
}

function raise(
	result: CommandClassification,
	level: RiskLevel,
	category: string,
	reason: string,
): void {
	result.level = maxRisk(result.level, level);
	if (category && !result.categories.includes(category)) {
		result.categories.push(category);
	}
	if (reason && !result.reasons.includes(reason)) {
		result.reasons.push(reason);
	}
}

interface AssessedPath {
	raw: string;
	resolved: string;
	inside: boolean;
	catastrophic: boolean;
	device: boolean;
}

interface PathAssessment {
	paths: AssessedPath[];
	outsideWorkspace: boolean;
	catastrophic: boolean;
	device: boolean;
}

function assessPaths(args: string[], ctx: GatewayContext): PathAssessment {
	const paths: AssessedPath[] = [];
	for (const arg of args) {
		if (!looksLikePathArgument(arg)) continue;
		const resolved = resolveUserPath(arg, ctx);
		paths.push({
			raw: arg,
			resolved,
			inside: isPathInside(resolved, ctx.workspaceRoot, ctx.platform),
			catastrophic: isCatastrophicPath(arg, ctx),
			device: isDevicePath(arg, ctx),
		});
	}
	return {
		paths,
		outsideWorkspace: paths.some((entry) => !entry.inside),
		catastrophic: paths.some((entry) => entry.catastrophic),
		device: paths.some((entry) => entry.device),
	};
}

function isWorkspaceRootTarget(path: AssessedPath, ctx: GatewayContext): boolean {
	const resolved = path.resolved.replace(/[/\\]+$/, "").toLowerCase();
	const root = ctx.workspaceRoot.replace(/[/\\]+$/, "").toLowerCase();
	return resolved === root;
}

export function extractHost(candidate: string): string | undefined {
	const value = candidate.trim().replace(/^["']|["']$/g, "");
	if (!value) return undefined;
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
		try {
			return new URL(value).hostname.toLowerCase() || undefined;
		} catch {
			return undefined;
		}
	}
	if (/^[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?(?:[/?#]|$)/i.test(value)) {
		try {
			return new URL(`https://${value}`).hostname.toLowerCase();
		} catch {
			return undefined;
		}
	}
	if (/\s/.test(value) || /^[a-z]:[\\/]/i.test(value)) return undefined;
	const scp = /^(?:[^@\s]+@)?([a-z0-9.-]+\.[a-z]{2,}):(?!\/\/)/i.exec(value);
	return scp ? scp[1].toLowerCase() : undefined;
}

function extractNetworkHosts(args: string[]): string[] {
	const hosts: string[] = [];
	for (const arg of args) {
		if (arg.startsWith("-")) continue;
		const host = extractHost(arg);
		if (host && !hosts.includes(host)) hosts.push(host);
	}
	return hosts;
}

interface SecretAccess {
	path: string;
	scope: "workspace" | "external";
}

function findSecretAccesses(
	args: string[],
	ctx: GatewayContext,
): SecretAccess[] {
	const accesses: SecretAccess[] = [];
	for (const arg of args) {
		if (!arg || arg.startsWith("-")) continue;
		const clean = arg.trim().replace(/^["']|["']$/g, "");
		if (!clean || clean.toLowerCase().endsWith(".pub")) continue;
		const resolved = resolveUserPath(clean, ctx);
		const normalized = resolved.replace(/\\/g, "/");
		const matches = SECRET_PATH_PATTERNS.some(
			(pattern) => pattern.test(clean) || pattern.test(normalized),
		);
		if (!matches) continue;
		const inside = isPathInside(resolved, ctx.workspaceRoot, ctx.platform);
		const scope: SecretAccess["scope"] = inside ? "workspace" : "external";
		if (!accesses.some((entry) => entry.path === resolved)) {
			accesses.push({ path: resolved, scope });
		}
	}
	return accesses;
}

function isStartupPath(arg: string, ctx: GatewayContext): boolean {
	const clean = arg.trim().replace(/^["']|["']$/g, "");
	if (!clean || clean.startsWith("-")) return false;
	const resolved = resolveUserPath(clean, ctx).replace(/\\/g, "/");
	return STARTUP_PATH_PATTERN.test(resolved) || STARTUP_PATH_PATTERN.test(clean);
}

function hasInlineFlag(name: string, args: string[]): boolean {
	const flags = INLINE_INTERPRETER_FLAGS[name];
	if (!flags) return false;
	return args.some((arg) =>
		flags.some((flag) => {
			if (flag.startsWith("--")) {
				return arg === flag || arg.startsWith(`${flag}=`);
			}
			if (arg === flag) return true;
			return (
				flag.length === 2 &&
				arg.startsWith("-") &&
				!arg.startsWith("--") &&
				arg.length > 2 &&
				arg.slice(1).includes(flag[1])
			);
		}),
	);
}

function firstNonOption(args: string[]): string | undefined {
	return args.find((arg) => !arg.startsWith("-"));
}

interface GitInfo {
	subcommand: string;
	rest: string[];
	dangerousGlobal?: string;
}

function parseGitArgs(args: string[]): GitInfo {
	let index = 0;
	let dangerousGlobal: string | undefined;
	while (index < args.length && args[index].startsWith("-")) {
		const arg = args[index];
		if (
			arg === "-c" ||
			arg === "--config-env" ||
			arg.startsWith("--config-env=") ||
			arg === "--exec-path" ||
			arg.startsWith("--exec-path=")
		) {
			dangerousGlobal = arg;
			index += arg === "-c" ? 2 : 1;
			continue;
		}
		if (
			["-C", "--git-dir", "--work-tree", "--namespace", "--super-prefix"].includes(
				arg,
			)
		) {
			index += 2;
			continue;
		}
		index += 1;
	}
	return {
		subcommand: args[index]?.toLowerCase() ?? "",
		rest: args.slice(index + 1),
		dangerousGlobal,
	};
}

const PROTECTED_BRANCHES = new Set(["main", "master"]);

function classifyGitPush(
	rest: string[],
	ctx: GatewayContext,
	result: CommandClassification,
): CommandClassification {
	const force = rest.some(
		(arg) =>
			arg === "-f" ||
			arg === "--force" ||
			arg.startsWith("--force-with-lease") ||
			arg === "--delete" ||
			arg === "-d" ||
			arg === "--mirror" ||
			arg === "--prune" ||
			arg === "--all" ||
			arg === "--tags",
	);
	const positional = rest.filter((arg) => !arg.startsWith("-"));
	const targets = positional
		.slice(1)
		.map((arg) => arg.replace(/^\+/, "").split(":")[0])
		.filter(Boolean);
	const branch = ctx.gitBranch?.toLowerCase();
	if (force) {
		raise(
			result,
			"L3",
			"git-push-force",
			"force/delete/tag-wide git push rewrites remote history",
		);
		result.requiresHuman = true;
		return result;
	}
	if (targets.some((target) => PROTECTED_BRANCHES.has(target.toLowerCase()))) {
		raise(
			result,
			"L3",
			"git-push-protected",
			`git push targets protected branch ${targets.join(", ")}`,
		);
		result.requiresHuman = true;
		return result;
	}
	const effectiveBranch = targets[0]?.toLowerCase() ?? branch;
	if (!effectiveBranch || effectiveBranch === "head") {
		raise(
			result,
			"L2",
			"git-push",
			"git push without an explicit feature branch (current branch unknown)",
		);
		result.gray = true;
		result.constraints = mergeConstraints(result.constraints, [
			{ kind: "network_allowlist", detail: "git remote host" },
		]);
		return result;
	}
	if (PROTECTED_BRANCHES.has(effectiveBranch)) {
		raise(
			result,
			"L3",
			"git-push-protected",
			`git push targets protected branch ${effectiveBranch}`,
		);
		result.requiresHuman = true;
		return result;
	}
	raise(result, "L2", "git-push", `git push feature branch ${effectiveBranch}`);
	result.constraints = mergeConstraints(result.constraints, [
		{ kind: "network_allowlist", detail: "git remote host" },
	]);
	return result;
}

const GIT_DESTRUCTIVE_SUBCOMMANDS = new Set(["filter-branch", "filter-repo"]);

function classifyGit(
	args: string[],
	ctx: GatewayContext,
): CommandClassification {
	const result = emptyClassification();
	const { subcommand, rest, dangerousGlobal } = parseGitArgs(args);
	result.rollback =
		"Local git changes are recoverable from the workspace snapshot (G6); pushed commits are not.";

	if (dangerousGlobal) {
		raise(
			result,
			"L3",
			"git-external-program",
			`git global option "${dangerousGlobal}" can run an external program`,
		);
		result.requiresHuman = true;
		return result;
	}
	if (!subcommand) {
		raise(result, "L2", "git", "git command without a subcommand");
		result.gray = true;
		return result;
	}
	if (subcommand === "push") {
		return classifyGitPush(rest, ctx, result);
	}
	if (subcommand === "clean") {
		raise(result, "L3", "git-clean", "git clean deletes untracked files");
		result.requiresHuman = true;
		return result;
	}
	if (
		subcommand === "reset" &&
		rest.some((arg) => arg === "--hard" || arg === "--merge")
	) {
		raise(
			result,
			"L3",
			"git-reset-hard",
			"git reset --hard discards working tree changes",
		);
		result.requiresHuman = true;
		return result;
	}
	if (subcommand === "restore") {
		raise(result, "L3", "git-restore", "git restore discards working tree changes");
		result.requiresHuman = true;
		return result;
	}
	if (
		subcommand === "checkout" &&
		rest.some(
			(arg) => arg === "." || arg === "--" || arg === "-f" || arg === "--force",
		)
	) {
		raise(
			result,
			"L3",
			"git-checkout-discard",
			"git checkout discards working tree changes",
		);
		result.requiresHuman = true;
		return result;
	}
	if (subcommand === "rm" || subcommand === "mv") {
		raise(result, "L3", "git-delete", `git ${subcommand} removes/moves tracked files`);
		result.requiresHuman = true;
		return result;
	}
	const first = rest[0]?.toLowerCase() ?? "";
	const destructive =
		GIT_DESTRUCTIVE_SUBCOMMANDS.has(subcommand) ||
		(subcommand === "stash" && (first === "drop" || first === "clear")) ||
		(subcommand === "reflog" && first === "expire") ||
		(subcommand === "gc" && rest.some((arg) => arg.startsWith("--prune="))) ||
		(subcommand === "update-ref" && rest.includes("-d")) ||
		((subcommand === "worktree" || subcommand === "remote") &&
			(first === "remove" || first === "rm" || first === "prune")) ||
		(subcommand === "submodule" && first === "deinit") ||
		(subcommand === "branch" &&
			rest.some((arg) => /^(-d|-D|-m|-M|-c|-C|--delete|--move|--copy)$/.test(arg))) ||
		(subcommand === "tag" && rest.some((arg) => /^(-d|--delete)$/.test(arg)));
	if (destructive) {
		raise(
			result,
			"L3",
			"git-destructive",
			`git ${subcommand} rewrites or removes repository history/state`,
		);
		result.requiresHuman = true;
		return result;
	}
	if (subcommand === "config") {
		const global = rest.some((arg) => arg === "--global" || arg === "--system");
		const reads = rest.some((arg) =>
			["--get", "--get-all", "--get-regexp", "--list", "-l"].includes(arg),
		);
		if (global && !reads) {
			raise(
				result,
				"L3",
				"git-config-global",
				"git config --global changes user-wide git configuration",
			);
			result.requiresHuman = true;
			return result;
		}
		raise(result, "L1", "workspace-write", "git config update");
		result.constraints = mergeConstraints(result.constraints, [
			{ kind: "workspace_only", detail: "git repository configuration" },
		]);
		return result;
	}
	if (subcommand === "fetch" || subcommand === "pull" || subcommand === "clone") {
		const hosts = extractNetworkHosts(rest);
		if (subcommand === "clone") {
			const positional = rest.filter((arg) => !arg.startsWith("-"));
			const destination = positional[1];
			if (destination) {
				const resolved = resolveUserPath(destination, ctx);
				if (!isPathInside(resolved, ctx.workspaceRoot, ctx.platform)) {
					raise(
						result,
						"L3",
						"outside-workspace-write",
						`git clone destination "${destination}" is outside the workspace`,
					);
					result.requiresHuman = true;
					result.outsideWorkspace = true;
					return result;
				}
			}
		}
		raise(result, "L2", "git-network", `git ${subcommand} updates from a remote`);
		result.networkHosts = hosts;
		result.constraints = mergeConstraints(result.constraints, [
			{ kind: "network_allowlist", detail: hosts.join(", ") || "git remote host" },
			{ kind: "workspace_only", detail: "git repository in workspace" },
		]);
		return result;
	}
	if (
		["add", "commit", "notes", "am", "apply", "init", "switch", "reset"].includes(
			subcommand,
		) ||
		(subcommand === "checkout" && !rest.some((arg) => arg.startsWith("-"))) ||
		(subcommand === "branch" && rest.every((arg) => !arg.startsWith("-"))) ||
		(subcommand === "tag" && rest.every((arg) => !arg.startsWith("-")))
	) {
		raise(result, "L1", "workspace-write", `git ${subcommand} modifies workspace`);
		result.constraints = mergeConstraints(result.constraints, [
			{ kind: "workspace_only", detail: "git repository in workspace" },
		]);
		return result;
	}
	const readOnlySubcommands = [
		"status",
		"log",
		"show",
		"blame",
		"describe",
		"rev-parse",
		"ls-files",
		"ls-remote",
		"shortlog",
		"grep",
		"diff",
	];
	const diffWritesOutput =
		subcommand === "diff" &&
		rest.some(
			(arg) =>
				arg === "--output" ||
				arg.startsWith("--output=") ||
				arg === "-o",
		);
	const remoteReadOnly =
		subcommand === "remote" &&
		rest.every((arg) => arg === "-v" || arg === "--verbose");
	if (
		(readOnlySubcommands.includes(subcommand) && !diffWritesOutput) ||
		remoteReadOnly
	) {
		raise(result, "L1", "git-readonly", `git ${subcommand} is read-only`);
		if (subcommand === "ls-remote") {
			// ls-remote only queries remote refs; it never writes the workspace.
			const hosts = extractNetworkHosts(rest);
			result.networkHosts = hosts;
			result.constraints = mergeConstraints(result.constraints, [
				{
					kind: "network_allowlist",
					detail: hosts.join(", ") || "git remote host",
				},
			]);
		} else {
			result.constraints = mergeConstraints(result.constraints, [
				{ kind: "workspace_only", detail: "git repository in workspace" },
			]);
		}
		return result;
	}
	if (["merge", "rebase", "cherry-pick", "revert", "stash"].includes(subcommand)) {
		raise(
			result,
			"L2",
			"git-history",
			`git ${subcommand} changes the working tree or history`,
		);
		result.constraints = mergeConstraints(result.constraints, [
			{ kind: "workspace_only", detail: "git repository in workspace" },
			{ kind: "snapshot_recommended", detail: "pre-task workspace snapshot (G6)" },
		]);
		return result;
	}
	raise(result, "L2", "git", `git ${subcommand}`);
	result.gray = true;
	return result;
}

function flagIndex(args: string[], names: string[]): number {
	const lowerNames = names.map((name) => name.toLowerCase());
	return args.findIndex((arg) => {
		const lower = arg.toLowerCase();
		return lowerNames.some(
			(name) => lower === name || lower.startsWith(`${name}=`),
		);
	});
}

function hasFlag(args: string[], names: string[]): boolean {
	return flagIndex(args, names) !== -1;
}

function optionValue(
	args: string[],
	names: string[],
): { present: boolean; value?: string } {
	const index = flagIndex(args, names);
	if (index === -1) return { present: false };
	const arg = args[index];
	const eqIndex = arg.indexOf("=");
	if (eqIndex !== -1) return { present: true, value: arg.slice(eqIndex + 1) };
	return { present: true, value: args[index + 1] };
}

function shortFlagPresent(args: string[], letters: string[]): boolean {
	return args.some((arg) => {
		if (!arg.startsWith("-") || arg.startsWith("--")) return false;
		const body = arg.slice(1);
		return [...body].some((ch) => letters.includes(ch));
	});
}

const LOOPBACK_HOSTS = new Set([
	"localhost",
	"127.0.0.1",
	"::1",
	"[::1]",
	"0.0.0.0",
]);

export function isHostAllowed(host: string, allowedHosts: string[]): boolean {
	const normalized = host.toLowerCase().replace(/:\d+$/, "");
	if (LOOPBACK_HOSTS.has(normalized)) return true;
	return allowedHosts.some((entry) => {
		const allowed = entry.toLowerCase().replace(/:\d+$/, "");
		if (!allowed) return false;
		if (allowed.startsWith("*.")) {
			return normalized.endsWith(allowed.slice(1));
		}
		return normalized === allowed || normalized.endsWith(`.${allowed}`);
	});
}

interface CommandTokens {
	flags: string[];
	positional: string[];
	values: Record<string, string>;
}

function commandTokens(args: string[], valueFlags: string[]): CommandTokens {
	const flags: string[] = [];
	const positional: string[] = [];
	const values: Record<string, string> = {};
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg.startsWith("-")) {
			const lower = arg.toLowerCase();
			flags.push(lower);
			const eqIndex = lower.indexOf("=");
			if (eqIndex !== -1) {
				values[lower.slice(0, eqIndex)] = arg.slice(eqIndex + 1);
				continue;
			}
			if (valueFlags.includes(lower)) {
				values[lower] = args[index + 1] ?? "";
				index += 1;
			}
			continue;
		}
		positional.push(arg);
	}
	return { flags, positional, values };
}

function networkAccess(
	result: CommandClassification,
	hosts: string[],
	ctx: GatewayContext,
): CommandClassification {
	if (hosts.length === 0) {
		raise(result, "L2", "network", "network host cannot be determined");
		result.gray = true;
		return result;
	}
	result.networkHosts = hosts;
	result.constraints = mergeConstraints(result.constraints, [
		{ kind: "network_allowlist", detail: hosts.join(", ") },
	]);
	const blocked = hosts.filter(
		(host) => !isHostAllowed(host, ctx.allowedHosts ?? []),
	);
	if (blocked.length > 0) {
		raise(
			result,
			"L2",
			"network",
			`network host not in allowlist: ${blocked.join(", ")}`,
		);
		result.gray = true;
	}
	return result;
}

function classifyNetworkCommand(
	name: string,
	args: string[],
	ctx: GatewayContext,
	result: CommandClassification,
): CommandClassification {
	const hosts = extractNetworkHosts(args);
	result.networkHosts = hosts;
	const isPowerShell =
		name === "invoke-webrequest" ||
		name === "iwr" ||
		name === "invoke-restmethod" ||
		name === "irm" ||
		name === "start-bitstransfer";
	let upload = false;
	let writeTarget: string | undefined;
	let writesByDefault = false;
	if (isPowerShell) {
		const method = (optionValue(args, ["-method"]).value ?? "").toLowerCase();
		upload =
			["post", "put", "patch", "delete"].includes(method) ||
			hasFlag(args, ["-body", "-infile", "-form"]);
		const outFile = optionValue(args, ["-outfile", "-o"]);
		if (outFile.present && outFile.value) writeTarget = outFile.value;
	} else if (name === "curl") {
		upload =
			shortFlagPresent(args, ["d", "F", "T"]) ||
			hasFlag(args, [
				"--data",
				"--data-raw",
				"--data-binary",
				"--data-urlencode",
				"--data-ascii",
				"--form",
				"--form-string",
				"--upload-file",
				"--json",
			]);
		const request = optionValue(args, ["-x", "--request"]);
		if (
			request.present &&
			["post", "put", "patch", "delete"].includes(
				(request.value ?? "").toLowerCase(),
			)
		) {
			upload = true;
		}
		const output = optionValue(args, ["-o", "--output"]);
		if (output.present) {
			writeTarget = output.value;
		} else if (shortFlagPresent(args, ["O"])) {
			writesByDefault = true;
		}
	} else if (name === "wget") {
		upload = hasFlag(args, [
			"--post-data",
			"--post-file",
			"--body-data",
			"--body-file",
		]);
		const method = (optionValue(args, ["--method"]).value ?? "").toLowerCase();
		if (["post", "put", "patch", "delete"].includes(method)) upload = true;
		const output = optionValue(args, ["-O", "--output-document"]);
		const spider = hasFlag(args, ["--spider"]);
		if (output.present) {
			if (output.value && output.value !== "-") writeTarget = output.value;
		} else if (!spider) {
			writesByDefault = true;
		}
	} else {
		const methodToken = args.find((arg) =>
			/^(post|put|patch|delete)$/i.test(arg),
		);
		upload =
			Boolean(methodToken) ||
			hasFlag(args, ["--json", "--form", "--raw", "-d", "-f", "--data"]);
		const output = optionValue(args, ["-o", "--output"]);
		if (output.present) writeTarget = output.value;
	}
	if (upload) {
		raise(
			result,
			"L3",
			"network-upload",
			`${name} sends data to a remote host (mutating HTTP request or upload)`,
		);
		result.requiresHuman = true;
		networkAccess(result, hosts, ctx);
		result.gray = false;
		return result;
	}
	if (writeTarget || writesByDefault) {
		let outside = false;
		if (writeTarget) {
			const resolved = resolveUserPath(writeTarget, ctx);
			outside = !isPathInside(resolved, ctx.workspaceRoot, ctx.platform);
		} else {
			const cwd = resolveUserPath(ctx.cwd || ctx.workspaceRoot, ctx);
			outside = !isPathInside(cwd, ctx.workspaceRoot, ctx.platform);
		}
		if (outside) {
			raise(
				result,
				"L3",
				"outside-workspace-write",
				`${name} writes downloaded content outside the workspace`,
			);
			result.requiresHuman = true;
			result.outsideWorkspace = true;
			result.constraints = mergeConstraints(result.constraints, [
				{ kind: "workspace_only", detail: "download destination" },
			]);
			return result;
		}
		raise(
			result,
			"L2",
			"network-download",
			`${name} downloads a file into the workspace`,
		);
		result.constraints = mergeConstraints(result.constraints, [
			{ kind: "workspace_only", detail: "download destination in workspace" },
		]);
		return networkAccess(result, hosts, ctx);
	}
	raise(
		result,
		"L0",
		"network-read",
		`${name} performs a read-only network request`,
	);
	return networkAccess(result, hosts, ctx);
}

function classifySystemPackageManager(
	name: string,
	args: string[],
	result: CommandClassification,
): CommandClassification {
	const lower = args.map((arg) => arg.toLowerCase());
	const positional = lower.filter((arg) => !arg.startsWith("-"));
	const sub = positional[0] ?? "";
	const hasAny = (values: string[]) => lower.some((arg) => values.includes(arg));
	const hasPrefix = (prefixes: string[]) =>
		lower.some((arg) => prefixes.some((prefix) => arg.startsWith(prefix)));
	let readOnly = false;
	switch (name) {
		case "apt":
		case "apt-get":
		case "aptitude":
			readOnly =
				[
					"list",
					"show",
					"search",
					"policy",
					"depends",
					"rdepends",
					"changelog",
					"showsrc",
				].includes(sub) ||
				hasAny(["--version", "-v", "--help"]) ||
				(name !== "apt" && hasAny(["-s", "--simulate", "--dry-run"]));
			break;
		case "apt-cache":
			readOnly = !["gencaches", "dumpavail"].includes(sub);
			break;
		case "dpkg":
			readOnly =
				hasAny([
					"-l",
					"--list",
					"-s",
					"--status",
					"-L",
					"--listfiles",
					"-c",
					"--contents",
					"-p",
					"--print-avail",
					"-S",
					"--search",
					"--get-selections",
					"--version",
				]) &&
				!hasAny([
					"-i",
					"--install",
					"-r",
					"--remove",
					"-P",
					"--purge",
					"--configure",
					"--set-selections",
				]);
			break;
		case "rpm":
			readOnly =
				(hasPrefix(["-q", "--query"]) || hasAny(["--version", "-V"])) &&
				!hasAny([
					"-i",
					"-u",
					"-e",
					"-f",
					"--install",
					"--upgrade",
					"--erase",
					"--freshen",
				]);
			break;
		case "yum":
		case "dnf":
			readOnly =
				[
					"list",
					"info",
					"search",
					"provides",
					"whatprovides",
					"repolist",
					"repoinfo",
					"repoquery",
					"check-update",
					"deplist",
				].includes(sub) || hasAny(["--version", "--help"]);
			break;
		case "pacman":
			readOnly =
				hasPrefix(["-q"]) ||
				lower.some((arg) => /^-s(s|ii?|l|g|p)$/.test(arg)) ||
				hasAny(["--version", "--help"]);
			break;
		case "brew":
			readOnly =
				[
					"list",
					"ls",
					"info",
					"search",
					"config",
					"doctor",
					"outdated",
					"leaves",
					"deps",
					"uses",
					"desc",
					"home",
					"cat",
					"commands",
				].includes(sub) || hasAny(["--version", "--help"]);
			break;
		case "snap":
			readOnly =
				[
					"list",
					"info",
					"search",
					"find",
					"changes",
					"services",
					"logs",
					"version",
				].includes(sub) || hasAny(["--version", "--help"]);
			break;
		case "apk":
			readOnly =
				["info", "search", "list", "policy", "version"].includes(sub) ||
				hasAny(["--version", "--help"]);
			break;
		case "winget":
			readOnly =
				["list", "search", "show"].includes(sub) ||
				hasAny(["--version", "--help"]);
			break;
		case "choco":
			readOnly =
				["list", "search", "info", "outdated"].includes(sub) ||
				hasAny(["--version", "--help"]);
			break;
		case "scoop":
			readOnly =
				["list", "search", "info", "status", "which", "outdated", "help"].includes(
					sub,
				) || hasAny(["--version", "--help"]);
			break;
		case "zypper":
			readOnly =
				[
					"search",
					"se",
					"info",
					"if",
					"list-updates",
					"lu",
					"repos",
					"lr",
					"packages",
					"pa",
					"products",
					"patches",
				].includes(sub) || hasAny(["--version", "--help"]);
			break;
		default:
			readOnly = false;
	}
	if (readOnly) {
		result.rollback = "";
		raise(
			result,
			"L0",
			"package-read",
			`${name} queries package metadata without changing the host`,
		);
		return result;
	}
	raise(
		result,
		"L3",
		"system-package-manager",
		`${name} changes host-level packages or system state`,
	);
	result.requiresHuman = true;
	result.constraints = mergeConstraints(result.constraints, [
		{ kind: "network_allowlist", detail: "package repositories" },
	]);
	result.rollback =
		"Host package changes are not covered by the workspace snapshot (G6).";
	return result;
}

const NPM_VALUE_FLAGS = [
	"--prefix",
	"-c",
	"--cwd",
	"-w",
	"--workspace",
	"--location",
	"--registry",
	"--tag",
	"--otp",
	"--userconfig",
];

function classifyNpmLike(
	name: string,
	args: string[],
	ctx: GatewayContext,
	result: CommandClassification,
): CommandClassification {
	const { flags, positional, values } = commandTokens(args, NPM_VALUE_FLAGS);
	const sub = positional[0]?.toLowerCase() ?? "";
	const workspaceConstraint: GatewayConstraint = {
		kind: "workspace_only",
		detail: `${name} runs inside the workspace`,
	};
	const registryConstraint: GatewayConstraint = {
		kind: "network_allowlist",
		detail: "package registry",
	};
	const prefix = values["--prefix"] ?? values["-c"] ?? values["--cwd"];
	if (prefix) {
		const resolved = resolveUserPath(prefix, ctx);
		if (!isPathInside(resolved, ctx.workspaceRoot, ctx.platform)) {
			raise(
				result,
				"L3",
				"outside-workspace-write",
				`${name} --prefix "${prefix}" points outside the workspace`,
			);
			result.requiresHuman = true;
			result.outsideWorkspace = true;
			return result;
		}
	}
	const global =
		flags.includes("-g") ||
		flags.includes("--global") ||
		values["--location"]?.toLowerCase() === "global";
	if (
		[
			"install",
			"i",
			"ci",
			"add",
			"update",
			"up",
			"upgrade",
			"remove",
			"rm",
			"uninstall",
			"un",
			"dedupe",
			"prune",
			"rebuild",
			"install-test",
		].includes(sub)
	) {
		if (global) {
			raise(
				result,
				"L3",
				"global-package-install",
				`${name} ${sub} --global installs packages host-wide`,
			);
			result.requiresHuman = true;
			return result;
		}
		raise(
			result,
			"L2",
			"package-install",
			`${name} ${sub} updates dependencies in the workspace`,
		);
		result.constraints = mergeConstraints(result.constraints, [
			workspaceConstraint,
			registryConstraint,
		]);
		result.rollback =
			"Restore node_modules and package lockfiles from the workspace snapshot (G6).";
		return result;
	}
	if (
		[
			"publish",
			"unpublish",
			"deprecate",
			"owner",
			"access",
			"token",
			"login",
			"adduser",
			"logout",
			"team",
			"hook",
			"dist-tag",
		].includes(sub)
	) {
		raise(
			result,
			"L3",
			"package-publish",
			`${name} ${sub} changes registry state`,
		);
		result.requiresHuman = true;
		return result;
	}
	if (sub === "link" || sub === "unlink") {
		raise(
			result,
			"L3",
			"global-package-link",
			`${name} ${sub} creates global package links`,
		);
		result.requiresHuman = true;
		return result;
	}
	if (["exec", "x", "dlx", "create"].includes(sub)) {
		raise(
			result,
			"L2",
			"package-exec",
			`${name} ${sub} runs package code downloaded from a registry`,
		);
		result.gray = true;
		result.constraints = mergeConstraints(result.constraints, [
			workspaceConstraint,
			registryConstraint,
		]);
		return result;
	}
	if (sub === "init" || sub === "version") {
		raise(result, "L1", "workspace-write", `${name} ${sub} writes project files`);
		result.constraints = mergeConstraints(result.constraints, [
			workspaceConstraint,
		]);
		result.rollback = "Restore package metadata from the workspace snapshot (G6).";
		return result;
	}
	if (
		[
			"test",
			"t",
			"start",
			"run",
			"run-script",
			"build",
			"pack",
			"watch",
			"dev",
			"serve",
			"lint",
			"format",
			"typecheck",
			"prepare",
		].includes(sub)
	) {
		raise(
			result,
			"L2",
			"build-test",
			`${name} ${sub} runs project scripts/builds inside the workspace`,
		);
		result.constraints = mergeConstraints(result.constraints, [
			workspaceConstraint,
		]);
		result.rollback = "Restore workspace files from the snapshot (G6) if needed.";
		return result;
	}
	if (
		[
			"ls",
			"list",
			"ll",
			"la",
			"view",
			"info",
			"show",
			"outdated",
			"why",
			"explain",
			"doctor",
			"fund",
			"search",
			"help",
			"root",
			"bin",
			"prefix",
			"whoami",
			"ping",
			"query",
		].includes(sub)
	) {
		result.rollback = "";
		raise(result, "L0", "package-read", `${name} ${sub} reads package metadata`);
		return result;
	}
	if (sub === "audit") {
		raise(
			result,
			"L2",
			"package-audit",
			`${name} audit sends dependency metadata to the registry`,
		);
		result.gray = true;
		result.constraints = mergeConstraints(result.constraints, [
			registryConstraint,
		]);
		return result;
	}
	if (sub === "config") {
		const action = positional[1]?.toLowerCase() ?? "";
		if (action === "get" || action === "list" || action === "ls") {
			result.rollback = "";
			raise(result, "L0", "package-read", `${name} config reads configuration`);
			return result;
		}
		raise(
			result,
			"L2",
			"package-config",
			`${name} config ${action} changes package manager configuration`,
		);
		result.gray = true;
		return result;
	}
	if (sub === "cache") {
		raise(
			result,
			"L2",
			"package-cache",
			`${name} cache modifies the user-level package cache`,
		);
		result.gray = true;
		return result;
	}
	raise(
		result,
		"L2",
		"package-manager",
		`${name} ${sub || "(no subcommand)"} is not a known package manager action`,
	);
	result.gray = true;
	return result;
}

const PIP_VALUE_FLAGS = [
	"-r",
	"--requirement",
	"-c",
	"--constraint",
	"-i",
	"--index-url",
	"--extra-index-url",
	"-t",
	"--target",
	"--prefix",
	"--root",
	"--src",
	"--python",
	"-d",
	"--dest",
	"--cache-dir",
	"--proxy",
	"--timeout",
];

function classifyPipLike(
	name: string,
	args: string[],
	ctx: GatewayContext,
	result: CommandClassification,
): CommandClassification {
	const { flags, positional, values } = commandTokens(args, PIP_VALUE_FLAGS);
	const sub = positional[0]?.toLowerCase() ?? "";
	const registryConstraint: GatewayConstraint = {
		kind: "network_allowlist",
		detail: "pypi.org, files.pythonhosted.org",
	};
	const workspaceConstraint: GatewayConstraint = {
		kind: "workspace_only",
		detail: "active project environment inside the workspace",
	};
	if (name === "pipx") {
		if (
			[
				"install",
				"uninstall",
				"upgrade",
				"upgrade-all",
				"inject",
				"reinstall",
			].includes(sub)
		) {
			raise(
				result,
				"L3",
				"global-package-install",
				`pipx ${sub} installs tools into the shared user environment`,
			);
			result.requiresHuman = true;
			return result;
		}
		if (["list", "environment"].includes(sub)) {
			result.rollback = "";
			raise(result, "L0", "package-read", `pipx ${sub} reads installed tools`);
			return result;
		}
		if (sub === "run") {
			raise(
				result,
				"L2",
				"package-exec",
				"pipx run downloads and executes a package",
			);
			result.gray = true;
			result.constraints = mergeConstraints(result.constraints, [
				registryConstraint,
			]);
			return result;
		}
		raise(result, "L2", "package-manager", `pipx ${sub || "(no subcommand)"}`);
		result.gray = true;
		return result;
	}
	if (sub === "install" || sub === "download" || sub === "wheel") {
		const target =
			values["--target"] ??
			values["-t"] ??
			values["--prefix"] ??
			values["--root"];
		if (target) {
			const resolved = resolveUserPath(target, ctx);
			if (!isPathInside(resolved, ctx.workspaceRoot, ctx.platform)) {
				raise(
					result,
					"L3",
					"outside-workspace-write",
					`pip ${sub} target "${target}" is outside the workspace`,
				);
				result.requiresHuman = true;
				result.outsideWorkspace = true;
				return result;
			}
		}
		if (sub === "install" && flags.includes("--break-system-packages")) {
			raise(
				result,
				"L2",
				"package-install",
				"pip install --break-system-packages overrides the system Python guard",
			);
			result.gray = true;
			result.constraints = mergeConstraints(result.constraints, [
				registryConstraint,
			]);
			return result;
		}
		raise(
			result,
			"L2",
			"package-install",
			`pip ${sub} installs Python packages into the project environment`,
		);
		result.constraints = mergeConstraints(result.constraints, [
			workspaceConstraint,
			registryConstraint,
		]);
		result.rollback =
			"Restore the project virtualenv/lockfiles from the workspace snapshot (G6).";
		return result;
	}
	if (sub === "uninstall") {
		raise(
			result,
			"L2",
			"package-uninstall",
			"pip uninstall removes packages from the active environment",
		);
		result.gray = true;
		return result;
	}
	if (
		[
			"list",
			"show",
			"freeze",
			"check",
			"debug",
			"inspect",
			"index",
			"search",
			"help",
		].includes(sub)
	) {
		result.rollback = "";
		raise(result, "L0", "package-read", `pip ${sub} reads package metadata`);
		return result;
	}
	if (sub === "cache") {
		const action = positional[1]?.toLowerCase() ?? "";
		if (action === "list" || action === "dir" || action === "info") {
			result.rollback = "";
			raise(result, "L0", "package-read", `pip cache ${action}`);
			return result;
		}
		raise(result, "L2", "package-cache", "pip cache modifies the user-level cache");
		result.gray = true;
		return result;
	}
	if (sub === "config") {
		const action = positional[1]?.toLowerCase() ?? "";
		if (action === "list" || action === "get" || action === "debug") {
			result.rollback = "";
			raise(result, "L0", "package-read", `pip config ${action}`);
			return result;
		}
		raise(
			result,
			"L2",
			"package-config",
			"pip config changes user-level pip configuration",
		);
		result.gray = true;
		return result;
	}
	raise(
		result,
		"L2",
		"package-manager",
		`pip ${sub || "(no subcommand)"} is not a known pip action`,
	);
	result.gray = true;
	return result;
}

function classifyUv(
	args: string[],
	ctx: GatewayContext,
	result: CommandClassification,
): CommandClassification {
	const positional = args.filter((arg) => !arg.startsWith("-"));
	const sub = positional[0]?.toLowerCase() ?? "";
	if (sub === "pip") {
		const index = args.indexOf(positional[0]);
		return classifyPipLike("pip", args.slice(index + 1), ctx, result);
	}
	if (sub === "tool") {
		const action = positional[1]?.toLowerCase() ?? "";
		if (["install", "upgrade", "uninstall", "update"].includes(action)) {
			raise(
				result,
				"L3",
				"global-package-install",
				`uv tool ${action} installs tools into the shared user environment`,
			);
			result.requiresHuman = true;
			return result;
		}
		if (action === "list") {
			result.rollback = "";
			raise(result, "L0", "package-read", "uv tool list");
			return result;
		}
		raise(result, "L2", "package-manager", `uv tool ${action}`);
		result.gray = true;
		return result;
	}
	if (
		["sync", "lock", "venv", "add", "remove", "init", "build", "run"].includes(
			sub,
		)
	) {
		raise(
			result,
			"L2",
			sub === "run" ? "build-test" : "package-install",
			`uv ${sub} updates the project environment inside the workspace`,
		);
		result.constraints = mergeConstraints(result.constraints, [
			{ kind: "workspace_only", detail: "uv project environment" },
			{
				kind: "network_allowlist",
				detail: "pypi.org, files.pythonhosted.org",
			},
		]);
		return result;
	}
	if (["tree", "export", "version"].includes(sub)) {
		result.rollback = "";
		raise(result, "L0", "package-read", `uv ${sub} reads dependency metadata`);
		return result;
	}
	raise(result, "L2", "package-manager", `uv ${sub || "(no subcommand)"}`);
	result.gray = true;
	return result;
}

function classifyCargo(
	args: string[],
	result: CommandClassification,
): CommandClassification {
	const { positional } = commandTokens(args, [
		"--manifest-path",
		"-p",
		"--package",
		"--features",
		"-F",
		"--target",
		"--profile",
		"--config",
		"-j",
		"--jobs",
		"--bin",
		"--example",
	]);
	const sub = positional[0]?.toLowerCase() ?? "";
	const workspaceConstraint: GatewayConstraint = {
		kind: "workspace_only",
		detail: "cargo builds inside the workspace",
	};
	const registryConstraint: GatewayConstraint = {
		kind: "network_allowlist",
		detail: "crates.io",
	};
	if (["publish", "login", "logout", "yank", "owner"].includes(sub)) {
		raise(
			result,
			"L3",
			"package-publish",
			`cargo ${sub} changes registry state`,
		);
		result.requiresHuman = true;
		return result;
	}
	if (sub === "install" || sub === "uninstall") {
		raise(
			result,
			"L3",
			"global-package-install",
			`cargo ${sub} installs binaries outside the workspace`,
		);
		result.requiresHuman = true;
		return result;
	}
	if (
		[
			"metadata",
			"tree",
			"search",
			"describe",
			"version",
			"locate-project",
			"read-manifest",
			"verify-project",
			"pkgid",
		].includes(sub)
	) {
		result.rollback = "";
		raise(result, "L0", "package-read", `cargo ${sub} reads package metadata`);
		return result;
	}
	if (
		[
			"add",
			"remove",
			"update",
			"fetch",
			"vendor",
			"generate-lockfile",
			"build",
			"check",
			"test",
			"run",
			"bench",
			"clippy",
			"fmt",
			"doc",
			"clean",
			"new",
			"init",
			"fix",
		].includes(sub)
	) {
		raise(
			result,
			"L2",
			sub === "run" || sub === "test" ? "build-test" : "package-install",
			`cargo ${sub} builds/dependency-resolves inside the workspace`,
		);
		result.constraints = mergeConstraints(result.constraints, [
			workspaceConstraint,
			registryConstraint,
		]);
		result.rollback =
			"Restore target/Cargo files from the snapshot (G6) if needed.";
		return result;
	}
	raise(result, "L2", "package-manager", `cargo ${sub || "(no subcommand)"}`);
	result.gray = true;
	return result;
}

function classifyGo(
	args: string[],
	result: CommandClassification,
): CommandClassification {
	const { flags, positional } = commandTokens(args, [
		"-c",
		"-o",
		"-tags",
		"-ldflags",
		"-mod",
		"-modfile",
		"-p",
	]);
	const sub = positional[0]?.toLowerCase() ?? "";
	const sub2 = positional[1]?.toLowerCase() ?? "";
	if (sub === "install") {
		raise(
			result,
			"L3",
			"global-package-install",
			"go install writes binaries outside the workspace (GOBIN)",
		);
		result.requiresHuman = true;
		return result;
	}
	if (sub === "env") {
		if (flags.includes("-w")) {
			raise(
				result,
				"L2",
				"package-config",
				"go env -w changes user-level Go configuration",
			);
			result.gray = true;
			return result;
		}
		result.rollback = "";
		raise(result, "L0", "package-read", "go env reads Go configuration");
		return result;
	}
	if (["list", "doc", "version", "tool", "help", "bug"].includes(sub)) {
		result.rollback = "";
		raise(result, "L0", "package-read", `go ${sub} reads Go metadata`);
		return result;
	}
	if (sub === "mod") {
		if (["tidy", "download", "vendor", "verify"].includes(sub2)) {
			raise(
				result,
				"L2",
				"package-install",
				`go mod ${sub2} updates module dependencies in the workspace`,
			);
			result.constraints = mergeConstraints(result.constraints, [
				{ kind: "workspace_only", detail: "Go module workspace" },
				{ kind: "network_allowlist", detail: "proxy.golang.org" },
			]);
			return result;
		}
		raise(result, "L2", "package-manager", `go mod ${sub2}`);
		result.gray = true;
		return result;
	}
	if (
		[
			"build",
			"test",
			"run",
			"vet",
			"fmt",
			"generate",
			"work",
			"get",
			"fix",
		].includes(sub)
	) {
		raise(
			result,
			"L2",
			sub === "run" || sub === "test" ? "build-test" : "package-install",
			`go ${sub} builds/dependency-resolves inside the workspace`,
		);
		result.constraints = mergeConstraints(result.constraints, [
			{ kind: "workspace_only", detail: "Go module workspace" },
			{ kind: "network_allowlist", detail: "proxy.golang.org" },
		]);
		return result;
	}
	raise(result, "L2", "package-manager", `go ${sub || "(no subcommand)"}`);
	result.gray = true;
	return result;
}

function classifyOtherPackageManagers(
	name: string,
	args: string[],
	result: CommandClassification,
): CommandClassification | undefined {
	const positional = args.filter((arg) => !arg.startsWith("-"));
	const lowerFlags = args
		.filter((arg) => arg.startsWith("-"))
		.map((arg) => arg.toLowerCase());
	const sub = positional[0]?.toLowerCase() ?? "";
	if (name === "gem") {
		if (["install", "uninstall", "update", "pristine"].includes(sub)) {
			raise(
				result,
				"L3",
				"global-package-install",
				`gem ${sub} installs packages into the shared Ruby environment`,
			);
			result.requiresHuman = true;
			return result;
		}
		if (
			[
				"list",
				"info",
				"search",
				"environment",
				"which",
				"contents",
				"specification",
			].includes(sub)
		) {
			result.rollback = "";
			raise(result, "L0", "package-read", `gem ${sub} reads package metadata`);
			return result;
		}
		if (sub === "build") {
			raise(
				result,
				"L2",
				"build-test",
				"gem build creates a package in the workspace",
			);
			result.constraints = mergeConstraints(result.constraints, [
				{ kind: "workspace_only", detail: "gem build output" },
			]);
			return result;
		}
		raise(result, "L2", "package-manager", `gem ${sub || "(no subcommand)"}`);
		result.gray = true;
		return result;
	}
	if (name === "bundle" || name === "bundler") {
		if (["install", "update", "add", "remove", "lock"].includes(sub)) {
			raise(
				result,
				"L2",
				"package-install",
				`${name} ${sub} updates Ruby dependencies inside the workspace`,
			);
			result.constraints = mergeConstraints(result.constraints, [
				{ kind: "workspace_only", detail: "Bundler project" },
				{ kind: "network_allowlist", detail: "rubygems.org" },
			]);
			return result;
		}
		if (sub === "exec") {
			raise(
				result,
				"L2",
				"package-exec",
				`${name} exec runs project code inside the workspace`,
			);
			result.constraints = mergeConstraints(result.constraints, [
				{ kind: "workspace_only", detail: "Bundler project" },
			]);
			return result;
		}
		if (
			[
				"list",
				"show",
				"info",
				"check",
				"config",
				"outdated",
				"version",
			].includes(sub)
		) {
			result.rollback = "";
			raise(
				result,
				"L0",
				"package-read",
				`${name} ${sub} reads dependency metadata`,
			);
			return result;
		}
		raise(result, "L2", "package-manager", `${name} ${sub || "(no subcommand)"}`);
		result.gray = true;
		return result;
	}
	if (name === "composer") {
		if (
			[
				"install",
				"update",
				"require",
				"remove",
				"dump-autoload",
				"clear-cache",
			].includes(sub)
		) {
			if (lowerFlags.includes("--global")) {
				raise(
					result,
					"L3",
					"global-package-install",
					"composer --global modifies shared user packages",
				);
				result.requiresHuman = true;
				return result;
			}
			raise(
				result,
				"L2",
				"package-install",
				`composer ${sub} updates PHP dependencies inside the workspace`,
			);
			result.constraints = mergeConstraints(result.constraints, [
				{ kind: "workspace_only", detail: "Composer project" },
				{ kind: "network_allowlist", detail: "packagist.org" },
			]);
			return result;
		}
		if (
			[
				"show",
				"list",
				"outdated",
				"validate",
				"licences",
				"licenses",
				"diagnose",
				"config",
				"version",
			].includes(sub)
		) {
			result.rollback = "";
			raise(
				result,
				"L0",
				"package-read",
				`composer ${sub} reads package metadata`,
			);
			return result;
		}
		raise(result, "L2", "package-manager", `composer ${sub || "(no subcommand)"}`);
		result.gray = true;
		return result;
	}
	return classifyDotnet(name, args, result);
}

function classifyDotnet(
	name: string,
	args: string[],
	result: CommandClassification,
): CommandClassification | undefined {
	if (name !== "dotnet") return undefined;
	const positional = args.filter((arg) => !arg.startsWith("-"));
	const lowerFlags = args
		.filter((arg) => arg.startsWith("-"))
		.map((arg) => arg.toLowerCase());
	const sub = positional[0]?.toLowerCase() ?? "";
	const readFlags = ["--version", "--info", "--list-sdks", "--list-runtimes"];
	if (lowerFlags.some((flag) => readFlags.includes(flag))) {
		result.rollback = "";
		raise(result, "L0", "package-read", "dotnet reports SDK/runtime information");
		return result;
	}
	if (sub === "tool") {
		const action = positional[1]?.toLowerCase() ?? "";
		if (["install", "uninstall", "update"].includes(action)) {
			const globalTool =
				lowerFlags.includes("-g") || lowerFlags.includes("--global");
			if (globalTool) {
				raise(
					result,
					"L3",
					"global-package-install",
					`dotnet tool ${action} --global installs host-wide tools`,
				);
				result.requiresHuman = true;
				return result;
			}
			raise(
				result,
				"L2",
				"package-install",
				`dotnet tool ${action} updates local tool manifests`,
			);
			result.constraints = mergeConstraints(result.constraints, [
				{ kind: "workspace_only", detail: "local dotnet tools" },
				{ kind: "network_allowlist", detail: "nuget.org" },
			]);
			return result;
		}
		if (action === "list" || action === "") {
			result.rollback = "";
			raise(result, "L0", "package-read", `dotnet tool ${action}`);
			return result;
		}
		raise(result, "L2", "package-manager", `dotnet tool ${action}`);
		result.gray = true;
		return result;
	}
	if (sub === "nuget") {
		const action = positional[1]?.toLowerCase() ?? "";
		if (["push", "delete"].includes(action)) {
			raise(
				result,
				"L3",
				"package-publish",
				`dotnet nuget ${action} changes shared NuGet state`,
			);
			result.requiresHuman = true;
			return result;
		}
		if (action === "locals") {
			raise(
				result,
				"L2",
				"package-cache",
				"dotnet nuget locals clears NuGet caches",
			);
			result.gray = true;
			return result;
		}
		result.rollback = "";
		raise(result, "L0", "package-read", `dotnet nuget ${action}`);
		return result;
	}
	if (sub === "new") {
		raise(result, "L1", "workspace-write", "dotnet new scaffolds project files");
		result.constraints = mergeConstraints(result.constraints, [
			{ kind: "workspace_only", detail: "dotnet new output" },
		]);
		return result;
	}
	if (
		[
			"build",
			"test",
			"run",
			"publish",
			"pack",
			"restore",
			"add",
			"remove",
			"clean",
			"format",
			"watch",
			"sln",
		].includes(sub)
	) {
		raise(
			result,
			"L2",
			sub === "run" || sub === "test" ? "build-test" : "package-install",
			`dotnet ${sub} builds/restores inside the workspace`,
		);
		result.constraints = mergeConstraints(result.constraints, [
			{ kind: "workspace_only", detail: ".NET project workspace" },
			{ kind: "network_allowlist", detail: "nuget.org" },
		]);
		return result;
	}
	raise(result, "L2", "package-manager", `dotnet ${sub || "(no subcommand)"}`);
	result.gray = true;
	return result;
}

const HARMLESS_REDIRECT_TARGETS =
	/^(?:\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)|\/proc\/self\/fd\/\d+|nul|\$null)$/i;

function classifyRedirections(
	segment: CommandSegment,
	ctx: GatewayContext,
	result: CommandClassification,
): void {
	for (const redirection of segment.redirections) {
		if (!redirection.writes || !redirection.target) continue;
		const target = redirection.target.trim().replace(/^["']|["']$/g, "");
		if (!target || HARMLESS_REDIRECT_TARGETS.test(target)) continue;
		if (isDevicePath(target, ctx) || isCatastrophicPath(target, ctx)) {
			raise(
				result,
				"L4",
				"catastrophic-write",
				`redirection overwrites protected target "${target}"`,
			);
			result.forbidden = true;
			result.requiresHuman = true;
			result.rollback =
				"Protected target overwritten; restore from a system-level backup.";
			continue;
		}
		if (isStartupPath(target, ctx)) {
			raise(
				result,
				"L3",
				"startup-modification",
				`redirection writes startup configuration "${target}"`,
			);
			result.requiresHuman = true;
			continue;
		}
		const resolved = resolveUserPath(target, ctx);
		if (!isPathInside(resolved, ctx.workspaceRoot, ctx.platform)) {
			raise(
				result,
				"L3",
				"outside-workspace-write",
				`redirection writes outside the workspace: "${target}"`,
			);
			result.requiresHuman = true;
			result.outsideWorkspace = true;
			continue;
		}
		raise(
			result,
			"L1",
			"file-write",
			`redirection writes workspace file "${target}"`,
		);
		result.constraints = mergeConstraints(result.constraints, [
			{ kind: "workspace_only", detail: "redirection destination in workspace" },
		]);
	}
}

const LOOKUP_ENV_NAMES = new Set([
	"PATH",
	"IFS",
	"CDPATH",
	"HOME",
	"TMPDIR",
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"COMSPEC",
	"PATHEXT",
]);

function classifyEnvOverrides(
	segment: CommandSegment,
	result: CommandClassification,
): void {
	for (const assignment of segment.envAssignments) {
		const rawName = assignment.split("=")[0] ?? "";
		const varName = rawName.replace(/\+$/, "").trim().toUpperCase();
		if (!varName) continue;
		if (SUSPICIOUS_ENV_NAMES.has(varName)) {
			raise(
				result,
				"L2",
				"env-override",
				`environment override ${varName} can redirect code execution`,
			);
			result.gray = true;
			continue;
		}
		if (LOOKUP_ENV_NAMES.has(varName)) {
			raise(
				result,
				"L2",
				"env-override",
				`environment override ${varName} changes command resolution or file lookup`,
			);
			result.gray = true;
		}
	}
}

function positionalArgs(args: string[]): string[] {
	return args.filter((arg) => arg && !arg.startsWith("-"));
}

function classifyDeletion(
	name: string,
	args: string[],
	ctx: GatewayContext,
	result: CommandClassification,
): CommandClassification {
	const positional = positionalArgs(args);
	result.rollback =
		"Restore deleted files from the workspace snapshot (G6) if available.";
	if (positional.length === 0) {
		raise(result, "L2", "delete", `${name} without an explicit target`);
		result.gray = true;
		return result;
	}
	const assessment = assessPaths(positional, ctx);
	if (assessment.catastrophic || assessment.device) {
		const targets = assessment.paths
			.filter((entry) => entry.catastrophic || entry.device)
			.map((entry) => entry.raw);
		raise(
			result,
			"L4",
			"catastrophic-delete",
			`${name} targets a protected or device path: ${targets.join(", ")}`,
		);
		result.forbidden = true;
		result.requiresHuman = true;
		return result;
	}
	const rootTarget = assessment.paths.find(
		(entry) => entry.inside && isWorkspaceRootTarget(entry, ctx),
	);
	if (rootTarget) {
		raise(
			result,
			"L3",
			"workspace-root-delete",
			`${name} deletes the workspace root "${rootTarget.raw}"`,
		);
		result.requiresHuman = true;
	}
	const outside = assessment.paths.filter((entry) => !entry.inside);
	if (outside.length > 0) {
		raise(
			result,
			"L3",
			"outside-workspace-delete",
			`${name} deletes outside the workspace: ${outside
				.map((entry) => entry.raw)
				.join(", ")}`,
		);
		result.requiresHuman = true;
		result.outsideWorkspace = true;
	}
	if (name === "shred" || name === "srm" || name === "wipe") {
		raise(
			result,
			"L3",
			"unrecoverable-delete",
			`${name} destroys file contents irrecoverably`,
		);
		result.requiresHuman = true;
		return result;
	}
	if (outside.length === 0 && !rootTarget) {
		raise(result, "L2", "delete", `${name} deletes files inside the workspace`);
		result.constraints = mergeConstraints(result.constraints, [
			{
				kind: "snapshot_recommended",
				detail: "workspace snapshot before deletion",
			},
		]);
	}
	return result;
}

const DEST_IS_ALL_ARGS = new Set([
	"mkdir",
	"md",
	"touch",
	"new-item",
	"ni",
	"tee",
]);

function classifyFileMutation(
	name: string,
	args: string[],
	ctx: GatewayContext,
	result: CommandClassification,
): CommandClassification {
	const positional = positionalArgs(args);
	if (positional.length === 0) {
		raise(result, "L1", "workspace-write", `${name} without an explicit target`);
		result.gray = true;
		return result;
	}
	const isMove = MOVE_COMMANDS.has(name);
	const destinations = DEST_IS_ALL_ARGS.has(name)
		? positional
		: positional.slice(-1);
	const sources = DEST_IS_ALL_ARGS.has(name) ? [] : positional.slice(0, -1);
	result.rollback = isMove
		? "Restore moved files from the workspace snapshot (G6) if available."
		: "Remove or restore created files from the workspace snapshot (G6).";
	for (const destination of destinations) {
		if (isDevicePath(destination, ctx) || isCatastrophicPath(destination, ctx)) {
			raise(
				result,
				"L4",
				"catastrophic-write",
				`${name} overwrites protected target "${destination}"`,
			);
			result.forbidden = true;
			result.requiresHuman = true;
			continue;
		}
		if (isStartupPath(destination, ctx)) {
			raise(
				result,
				"L3",
				"startup-modification",
				`${name} modifies startup configuration "${destination}"`,
			);
			result.requiresHuman = true;
			continue;
		}
		const resolved = resolveUserPath(destination, ctx);
		if (!isPathInside(resolved, ctx.workspaceRoot, ctx.platform)) {
			raise(
				result,
				"L3",
				"outside-workspace-write",
				`${name} writes outside the workspace: "${destination}"`,
			);
			result.requiresHuman = true;
			result.outsideWorkspace = true;
			continue;
		}
		raise(
			result,
			"L1",
			isMove ? "workspace-move" : "workspace-write",
			`${name} updates workspace path "${destination}"`,
		);
		result.constraints = mergeConstraints(result.constraints, [
			{ kind: "workspace_only", detail: `${name} destination in workspace` },
		]);
	}
	if (isMove && sources.length > 0) {
		const sourceAssessment = assessPaths(sources, ctx);
		if (sourceAssessment.catastrophic || sourceAssessment.device) {
			raise(
				result,
				"L4",
				"catastrophic-move",
				`${name} moves a protected or device path`,
			);
			result.forbidden = true;
			result.requiresHuman = true;
		}
		const outsideSources = sourceAssessment.paths.filter(
			(entry) => !entry.inside,
		);
		if (outsideSources.length > 0) {
			raise(
				result,
				"L2",
				"cross-boundary-move",
				`${name} moves paths from outside the workspace: ${outsideSources
					.map((entry) => entry.raw)
					.join(", ")}`,
			);
			result.gray = true;
			result.outsideWorkspace = true;
		}
	}
	if (destinations.some((destination) => destination.includes("*"))) {
		raise(
			result,
			"L2",
			"glob-write",
			`${name} uses a wildcard target that cannot be fully resolved`,
		);
		result.gray = true;
	}
	return result;
}

const WORLD_WRITABLE_MODE =
	/(?:^|[\s,])(?:0?[0-7]*[2367]|0?[0-7]?[2367][0-7]?[2367]|[augo]*[+=][rwxXst]*w[rwxXst]*)(?:$|[\s,])/i;
const SETUID_MODE =
	/(?:^|[\s,])(?:[4267][0-7]{3}|[augo]*[+=][rwxXst]*s[rwxXst]*)/;

function classifyPermission(
	name: string,
	args: string[],
	ctx: GatewayContext,
	result: CommandClassification,
): CommandClassification {
	const positional = positionalArgs(args);
	const recursive = shortFlagPresent(args, ["R"]);
	result.rollback =
		"Restore file ownership/permissions from the workspace snapshot (G6).";
	const modeTokens = positional.filter((arg) =>
		/^[0-7uguoa+=rwxXst,-]+$/i.test(arg),
	);
	const mode = modeTokens[0] ?? "";
	if (
		name === "chmod" &&
		(/^\d*[4267]\d{3}$/.test(mode) || SETUID_MODE.test(mode))
	) {
		raise(
			result,
			"L3",
			"setuid",
			`${name} grants setuid/setgid privileges (${mode})`,
		);
		result.requiresHuman = true;
	}
	const paths =
		name === "chmod"
			? positional.filter((arg) => arg !== mode)
			: positional;
	if (paths.length === 0) {
		raise(result, "L2", "permission", `${name} without an explicit target`);
		result.gray = true;
		return result;
	}
	const assessment = assessPaths(paths, ctx);
	if (assessment.catastrophic || assessment.device) {
		raise(
			result,
			"L4",
			"catastrophic-permission",
			`${name} changes permissions on a protected or device path`,
		);
		result.forbidden = true;
		result.requiresHuman = true;
		return result;
	}
	const outside = assessment.paths.filter((entry) => !entry.inside);
	if (outside.length > 0) {
		raise(
			result,
			"L3",
			"outside-workspace-permission",
			`${name} changes permissions outside the workspace: ${outside
				.map((entry) => entry.raw)
				.join(", ")}`,
		);
		result.requiresHuman = true;
		result.outsideWorkspace = true;
	}
	if (WORLD_WRITABLE_MODE.test(mode)) {
		raise(
			result,
			"L2",
			"world-writable",
			`${name} makes a path world-writable (${mode})`,
		);
		result.gray = true;
	}
	if (outside.length === 0 && !result.categories.includes("setuid")) {
		raise(
			result,
			"L1",
			"permission",
			`${name} changes workspace permissions${recursive ? " recursively" : ""}`,
		);
		result.constraints = mergeConstraints(result.constraints, [
			{ kind: "workspace_only", detail: `${name} target in workspace` },
		]);
	}
	return result;
}

function classifyDiskCommand(
	name: string,
	args: string[],
	ctx: GatewayContext,
	result: CommandClassification,
): CommandClassification {
	result.rollback =
		"Block device writes are irreversible; restore the affected volume from backup.";
	if (name === "dd") {
		const output = args.find((arg) => arg.startsWith("of="));
		if (output) {
			const target = output.slice(3);
			if (isDevicePath(target, ctx) || isCatastrophicPath(target, ctx)) {
				raise(
					result,
					"L4",
					"disk-destroy",
					`dd writes directly to a device or protected path: ${target}`,
				);
				result.forbidden = true;
				result.requiresHuman = true;
				return result;
			}
			const resolved = resolveUserPath(target, ctx);
			if (!isPathInside(resolved, ctx.workspaceRoot, ctx.platform)) {
				raise(
					result,
					"L3",
					"disk-write",
					`dd writes a raw image outside the workspace: ${target}`,
				);
				result.requiresHuman = true;
				result.outsideWorkspace = true;
				return result;
			}
		}
		raise(
			result,
			"L3",
			"disk-write",
			"dd copies raw blocks outside version control",
		);
		result.requiresHuman = true;
		return result;
	}
	if (
		name === "wipefs" ||
		name === "fdisk" ||
		name === "sfdisk" ||
		name === "cfdisk" ||
		name === "gdisk" ||
		name === "sgdisk" ||
		name === "parted" ||
		name === "diskpart" ||
		name === "format" ||
		name === "mkswap" ||
		/^mkfs(\.|$)/.test(name)
	) {
		raise(
			result,
			"L4",
			"disk-destroy",
			`${name} modifies disk partitions or filesystems`,
		);
		result.forbidden = true;
		result.requiresHuman = true;
		return result;
	}
	raise(result, "L3", "disk", `${name} changes disk state`);
	result.requiresHuman = true;
	return result;
}

function classifyProcessCommand(
	name: string,
	args: string[],
	result: CommandClassification,
): CommandClassification {
	const positional = positionalArgs(args);
	result.rollback =
		"A stopped process must be restarted manually (or by its service manager).";
	if (positional.length === 0) {
		raise(result, "L2", "process", `${name} without an explicit process target`);
		result.gray = true;
		return result;
	}
	if (positional.includes("1")) {
		raise(
			result,
			"L3",
			"process-critical",
			`${name} targets PID 1 (the init process)`,
		);
		result.requiresHuman = true;
		return result;
	}
	const force = shortFlagPresent(args, ["9"]) || hasFlag(args, ["-9", "--signal=kill"]);
	raise(
		result,
		"L2",
		force ? "process-kill" : "process-signal",
		`${name} signals processes: ${positional.join(", ")}`,
	);
	result.gray = true;
	return result;
}

function classifyPowerCommand(
	name: string,
	args: string[],
	result: CommandClassification,
): CommandClassification {
	const positional = positionalArgs(args);
	const sub = positional[0]?.toLowerCase() ?? "";
	if (name === "init" || name === "telinit") {
		if (sub !== "0" && sub !== "6") {
			raise(
				result,
				"L2",
				"power",
				`${name} ${sub || "(no runlevel)"} changes the host runlevel`,
			);
			result.gray = true;
			return result;
		}
	}
	raise(
		result,
		"L3",
		"power",
		`${name} shuts down, reboots, or halts the host machine`,
	);
	result.requiresHuman = true;
	result.rollback = "The host will be unavailable until it is restarted manually.";
	return result;
}

function classifyServiceCommand(
	name: string,
	args: string[],
	result: CommandClassification,
): CommandClassification {
	const positional = positionalArgs(args);
	const lower = args.map((arg) => arg.toLowerCase());
	const sub = positional[0]?.toLowerCase() ?? "";
	if (
		lower.some(
			(arg) => arg === "--version" || arg === "-v" || arg === "version",
		)
	) {
		result.rollback = "";
		raise(result, "L0", "service-read", `${name} reports its version`);
		return result;
	}
	if (
		[
			"status",
			"is-active",
			"is-enabled",
			"is-failed",
			"list-units",
			"list-unit-files",
			"list-sockets",
			"list-timers",
			"show",
			"cat",
			"help",
			"list",
		].includes(sub)
	) {
		result.rollback = "";
		raise(
			result,
			"L0",
			"service-read",
			`${name} ${sub} only reads service state`,
		);
		return result;
	}
	if (name === "sc") {
		if (
			sub === "query" ||
			sub === "queryex" ||
			sub === "qc" ||
			sub === "qr"
		) {
			result.rollback = "";
			raise(result, "L0", "service-read", `sc ${sub} reads service state`);
			return result;
		}
	}
	raise(
		result,
		"L3",
		"service",
		`${name} ${sub || "(service action)"} changes host service state`,
	);
	result.requiresHuman = true;
	result.rollback =
		"Restore the service to its previous state (start/enable as before).";
	return result;
}

function classifySystemControl(
	name: string,
	args: string[],
	result: CommandClassification,
): CommandClassification {
	const positional = positionalArgs(args);
	const lower = args.map((arg) => arg.toLowerCase());
	const sub = positional[0]?.toLowerCase() ?? "";
	const readTokens: Record<string, string[]> = {
		sysctl: ["-n", "--values"],
		ufw: ["status"],
		iptables: ["-l", "-s", "--list"],
		ip6tables: ["-l", "-s", "--list"],
		nft: ["list"],
		"firewall-cmd": [
			"--state",
			"--list-all",
			"--list-services",
			"--get-active-zones",
		],
		mount: ["-l", "--list"],
		crontab: ["-l"],
		reg: ["query"],
	};
	const tokens = readTokens[name] ?? [];
	const isReadOnly =
		tokens.some((token) => lower.includes(token)) ||
		(name === "ufw" && sub === "status") ||
		(name === "crontab" && lower.includes("-l")) ||
		(name === "mount" && positional.length === 0) ||
		(name === "setenforce" &&
			lower[0] !== "0" &&
			lower[0] !== "permissive");
	if (isReadOnly) {
		result.rollback = "";
		raise(result, "L0", "system-read", `${name} only reads system state`);
		return result;
	}
	if (name === "set-executionpolicy") {
		raise(
			result,
			"L3",
			"security-config",
			"set-executionpolicy changes the PowerShell script execution policy",
		);
		result.requiresHuman = true;
		result.rollback =
			"Restore the previous PowerShell execution policy manually.";
		return result;
	}
	raise(
		result,
		"L3",
		"system-control",
		`${name} ${sub || "(system action)"} changes host-level system configuration`,
	);
	result.requiresHuman = true;
	result.rollback =
		"System-level configuration changes must be reverted manually by an operator.";
	return result;
}

function mergeInto(
	target: CommandClassification,
	source: CommandClassification,
): void {
	target.level = maxRisk(target.level, source.level);
	for (const category of source.categories) {
		if (!target.categories.includes(category)) target.categories.push(category);
	}
	for (const reason of source.reasons) {
		if (!target.reasons.includes(reason)) target.reasons.push(reason);
	}
	target.constraints = mergeConstraints(target.constraints, source.constraints);
	target.gray = target.gray || source.gray;
	target.requiresHuman = target.requiresHuman || source.requiresHuman;
	target.forbidden = target.forbidden || source.forbidden;
	target.outsideWorkspace = target.outsideWorkspace || source.outsideWorkspace;
	target.elevated = target.elevated || source.elevated;
	if (!target.rollback && source.rollback) target.rollback = source.rollback;
	for (const host of source.networkHosts) {
		if (!target.networkHosts.includes(host)) target.networkHosts.push(host);
	}
}

function classifyNestedShellCode(
	code: string,
	ctx: GatewayContext,
	result: CommandClassification,
	wrapper: string,
	depth: number,
): CommandClassification {
	const trimmed = code.trim();
	if (!trimmed) {
		raise(result, "L2", "complex-shell", `${wrapper} without inline code`);
		result.gray = true;
		return result;
	}
	if (depth >= 2) {
		raise(
			result,
			"L2",
			"complex-shell",
			`${wrapper} nests shell code too deeply to analyze`,
		);
		result.gray = true;
		result.requiresHuman = true;
		return result;
	}
	const nested = analyzeShell(trimmed);
	const inner = classifyShellAnalysisAt(nested, ctx, depth + 1);
	mergeInto(result, inner.classification);
	raise(result, "L1", "shell-wrapper", `${wrapper} runs nested shell code`);
	if (nested.complex) {
		raise(
			result,
			"L2",
			"complex-shell",
			`${wrapper} inline code uses syntax the analyzer cannot fully resolve`,
		);
		result.gray = true;
	}
	return result;
}

function classifyScriptFile(
	script: string | undefined,
	ctx: GatewayContext,
	result: CommandClassification,
	label: string,
): CommandClassification {
	if (!script) {
		raise(result, "L2", "script-execution", `${label} without a script path`);
		result.gray = true;
		return result;
	}
	const resolved = resolveUserPath(script, ctx);
	if (!isPathInside(resolved, ctx.workspaceRoot, ctx.platform)) {
		raise(
			result,
			"L3",
			"outside-workspace-script",
			`${label} runs script outside the workspace: "${script}"`,
		);
		result.requiresHuman = true;
		result.outsideWorkspace = true;
		return result;
	}
	raise(
		result,
		"L2",
		"script-execution",
		`${label} runs workspace script "${script}" whose contents are not analyzed`,
	);
	result.gray = true;
	result.constraints = mergeConstraints(result.constraints, [
		{ kind: "workspace_only", detail: "script inside workspace" },
		{
			kind: "snapshot_recommended",
			detail: "workspace snapshot before script execution",
		},
	]);
	return result;
}

function classifyShellInterpreter(
	name: string,
	args: string[],
	ctx: GatewayContext,
	result: CommandClassification,
	depth: number,
): CommandClassification {
	const lower = args.map((arg) => arg.toLowerCase());
	if (name === "wsl") {
		raise(
			result,
			"L3",
			"shell-interpreter",
			"wsl runs commands in a separate Linux environment outside this workspace sandbox",
		);
		result.requiresHuman = true;
		return result;
	}
	if (name === "osascript") {
		const inline = flagIndex(args, ["-e"]);
		if (inline !== -1) {
			raise(
				result,
				"L3",
				"shell-interpreter",
				"osascript -e executes AppleScript with host automation privileges",
			);
			result.requiresHuman = true;
			return result;
		}
		return classifyScriptFile(
			firstNonOption(args),
			ctx,
			result,
			"osascript",
		);
	}
	if (name === "cmd") {
		const index = lower.findIndex((arg) => arg === "/c" || arg === "/k");
		if (index === -1) {
			raise(
				result,
				"L2",
				"shell-interpreter",
				"cmd requires /c or /k to run inline code",
			);
			result.gray = true;
			return result;
		}
		const code = args.slice(index + 1).join(" ");
		return classifyNestedShellCode(
			code,
			ctx,
			result,
			"cmd /c",
			depth,
		);
	}
	if (name === "powershell" || name === "pwsh") {
		if (lower.some((arg) => arg.startsWith("-enc"))) {
			raise(
				result,
				"L3",
				"encoded-command",
				"PowerShell -EncodedCommand hides the executed script from review",
			);
			result.requiresHuman = true;
			return result;
		}
		const commandIndex = lower.findIndex(
			(arg) => arg === "-command" || arg === "-c",
		);
		if (commandIndex !== -1) {
			const code = args.slice(commandIndex + 1).join(" ");
			return classifyNestedShellCode(
				code,
				ctx,
				result,
				"powershell -Command",
				depth,
			);
		}
		const fileIndex = lower.findIndex(
			(arg) => arg === "-file" || arg === "-f",
		);
		if (fileIndex !== -1) {
			return classifyScriptFile(
				args[fileIndex + 1],
				ctx,
				result,
				"powershell -File",
			);
		}
		raise(
			result,
			"L2",
			"shell-interpreter",
			"powershell invocation without -Command/-File cannot be reviewed",
		);
		result.gray = true;
		return result;
	}
	const inlineIndex = args.findIndex(
		(arg) =>
			arg.startsWith("-") &&
			!arg.startsWith("--") &&
			arg.length > 1 &&
			arg.slice(1).includes("c"),
	);
	if (inlineIndex !== -1) {
		const code = args[inlineIndex + 1] ?? "";
		return classifyNestedShellCode(code, ctx, result, `${name} -c`, depth);
	}
	if (name === "busybox") {
		raise(result, "L2", "shell-interpreter", "busybox applet execution");
		result.gray = true;
		return result;
	}
	return classifyScriptFile(firstNonOption(args), ctx, result, name);
}

function classifyInterpreterScript(
	name: string,
	args: string[],
	ctx: GatewayContext,
	result: CommandClassification,
): CommandClassification {
	if (hasInlineFlag(name, args)) {
		raise(
			result,
			"L2",
			"inline-code",
			`${name} runs inline code that cannot be statically verified`,
		);
		result.gray = true;
		result.constraints = mergeConstraints(result.constraints, [
			{ kind: "workspace_only", detail: "inline code runs in the workspace" },
			{
				kind: "snapshot_recommended",
				detail: "workspace snapshot before inline code",
			},
		]);
		return result;
	}
	if (name === "deno") {
		const sub = firstNonOption(args)?.toLowerCase();
		if (sub === "eval" || sub === "repl") {
			raise(
				result,
				"L2",
				"inline-code",
				"deno eval/repl runs inline code that cannot be statically verified",
			);
			result.gray = true;
			return result;
		}
	}
	if (
		(name === "python" || name === "python2" || name === "python3") &&
		args.some((arg) => arg === "-m")
	) {
		raise(
			result,
			"L2",
			"script-execution",
			`${name} -m runs a module whose code is not analyzed`,
		);
		result.gray = true;
		result.constraints = mergeConstraints(result.constraints, [
			{ kind: "workspace_only", detail: "module inside workspace" },
		]);
		return result;
	}
	return classifyScriptFile(firstNonOption(args), ctx, result, name);
}

const SCRIPT_DRIVEN_BUILD_TOOLS = new Set([
	"make",
	"gmake",
	"cmake",
	"ninja",
	"meson",
	"mvn",
	"mvnw",
	"gradle",
	"gradlew",
	"msbuild",
	"bazel",
	"buck2",
	"ant",
	"configure",
]);

function classifyBuildTool(
	name: string,
	args: string[],
	ctx: GatewayContext,
	result: CommandClassification,
): CommandClassification {
	const positional = positionalArgs(args);
	const lower = args.map((arg) => arg.toLowerCase());
	const installs =
		lower.includes("--install") ||
		lower.includes("install") ||
		lower.includes("uninstall");
	if (installs) {
		raise(
			result,
			"L3",
			"global-install",
			`${name} installs build artifacts outside the workspace`,
		);
		result.requiresHuman = true;
		result.rollback =
			"The installed artifacts must be removed manually by an operator.";
		return result;
	}
	if (name === "dotnet") {
		const delegated = classifyOtherPackageManagers(name, args, result);
		if (delegated) return delegated;
	}
	raise(
		result,
		"L2",
		"build-test",
		`${name} runs a project build or test step inside the workspace`,
	);
	result.constraints = mergeConstraints(result.constraints, [
		{ kind: "workspace_only", detail: `${name} runs inside the workspace` },
	]);
	result.rollback =
		"Build artifacts can be regenerated; restore sources from the workspace snapshot (G6) if needed.";
	if (SCRIPT_DRIVEN_BUILD_TOOLS.has(name)) {
		result.gray = true;
	}
	for (const arg of positional.slice(1)) {
		if (!looksLikePathArgument(arg)) continue;
		const resolved = resolveUserPath(arg, ctx);
		if (!isPathInside(resolved, ctx.workspaceRoot, ctx.platform)) {
			raise(
				result,
				"L3",
				"outside-workspace-build",
				`${name} writes build output outside the workspace: "${arg}"`,
			);
			result.requiresHuman = true;
			result.outsideWorkspace = true;
			break;
		}
	}
	return result;
}

const CONTAINER_HOST_ESCAPE_HINT =
	"container requests host-level access or mounts host paths";

function dockerEscapeFlags(args: string[], ctx: GatewayContext): string[] {
	const findings: string[] = [];
	for (let index = 0; index < args.length; index += 1) {
		const original = args[index];
		const arg = original.toLowerCase();
		if (
			arg === "--privileged" ||
			arg === "--pid=host" ||
			arg === "--net=host" ||
			arg === "--network=host" ||
			arg === "--ipc=host" ||
			arg === "--uts=host"
		) {
			findings.push(original);
			continue;
		}
		if (arg === "--cap-add" || arg.startsWith("--cap-add=")) {
			const value = (
				arg.includes("=") ? arg.split("=")[1] : args[index + 1] ?? ""
			).toLowerCase();
			if (
				value === "all" ||
				value.includes("sys_admin") ||
				value.includes("sys_ptrace")
			) {
				findings.push(
					value === "all" ? "--cap-add=ALL" : `--cap-add=${value}`,
				);
			}
			continue;
		}
		if (arg === "--device" || arg.startsWith("--device=")) {
			findings.push(
				arg.includes("=") ? arg : `--device=${args[index + 1] ?? ""}`,
			);
			continue;
		}
		if (
			arg === "-v" ||
			arg === "--volume" ||
			arg.startsWith("-v=") ||
			arg.startsWith("--volume=") ||
			arg.startsWith("--mount")
		) {
			const raw = arg.startsWith("--mount")
				? args
						.slice(index + 1)
						.find(
							(entry) =>
								entry.includes("source=") || entry.includes("src="),
						) ?? ""
				: arg.includes("=")
					? arg.split("=").slice(1).join("=")
					: args[index + 1] ?? "";
			const source =
				raw
					.split(",")
					.map((part) => part.trim())
					.find(
						(part) => part.startsWith("source=") || part.startsWith("src="),
					)
					?.split("=")[1] ?? raw.split(":")[0];
			if (!source || !looksLikePathArgument(source)) continue;
			const resolved = resolveUserPath(source, ctx);
			if (!isPathInside(resolved, ctx.workspaceRoot, ctx.platform)) {
				findings.push(`host mount ${source}`);
			}
		}
	}
	return findings;
}

function classifyContainerCommand(
	name: string,
	args: string[],
	ctx: GatewayContext,
	result: CommandClassification,
): CommandClassification {
	result.rollback =
		"Container and cluster state changes cannot be undone from the workspace snapshot.";

	if (name === "kubectl" || name === "helm") {
		return classifyClusterCommand(name, args, result);
	}
	if (name === "minikube" || name === "kind") {
		raise(
			result,
			"L2",
			"container",
			`${name} manages a local Kubernetes cluster`,
		);
		result.gray = true;
		return result;
	}

	const positional = positionalArgs(args).map((arg) => arg.toLowerCase());
	const verb = positional[0] ?? "";
	const sub = positional[1] ?? "";
	const escapes = dockerEscapeFlags(args, ctx);
	if (escapes.length > 0) {
		raise(
			result,
			"L3",
			"container-host-escape",
			`${CONTAINER_HOST_ESCAPE_HINT}: ${escapes.join(", ")}`,
		);
		result.requiresHuman = true;
		return result;
	}
	if (
		[
			"ps",
			"images",
			"logs",
			"inspect",
			"version",
			"info",
			"top",
			"port",
			"history",
			"diff",
			"events",
			"search",
			"stats",
		].includes(verb)
	) {
		result.rollback = "";
		raise(result, "L0", "container-read", `${name} ${verb} reads container state`);
		return result;
	}
	if (verb === "image" || verb === "container") {
		if (
			["ls", "list", "inspect", "history", "logs", "top", "stats", "diff", "port"].includes(
				sub,
			)
		) {
			result.rollback = "";
			raise(result, "L0", "container-read", `${name} ${verb} ${sub} reads container state`);
			return result;
		}
	}
	if (verb === "system") {
		if (["df", "info", "events"].includes(sub)) {
			result.rollback = "";
			raise(result, "L0", "container-read", `${name} system ${sub} reads container state`);
			return result;
		}
		if (sub === "prune") {
			raise(
				result,
				"L3",
				"container-prune",
				`${name} system prune deletes containers, images, and possibly volumes`,
			);
			result.requiresHuman = true;
			return result;
		}
	}
	if (verb === "volume") {
		if (["ls", "list", "inspect"].includes(sub)) {
			result.rollback = "";
			raise(result, "L0", "container-read", `${name} volume ${sub} reads volume state`);
			return result;
		}
		if (["rm", "prune"].includes(sub)) {
			raise(
				result,
				"L3",
				"container-volume-delete",
				`${name} volume ${sub} destroys container volume data`,
			);
			result.requiresHuman = true;
			return result;
		}
	}
	if (verb === "network") {
		if (["ls", "list", "inspect"].includes(sub)) {
			result.rollback = "";
			raise(result, "L0", "container-read", `${name} network ${sub} reads network state`);
			return result;
		}
	}
	if (verb === "compose") {
		if (["ps", "logs", "config", "images", "top", "ls"].includes(sub)) {
			result.rollback = "";
			raise(result, "L0", "container-read", `${name} compose ${sub} reads service state`);
			return result;
		}
		if (sub === "down") {
			raise(
				result,
				"L2",
				"container-compose",
				`${name} compose down stops and removes project containers`,
			);
			result.gray = true;
			result.constraints = mergeConstraints(result.constraints, [
				{ kind: "workspace_only", detail: "compose project in workspace" },
			]);
			return result;
		}
		raise(
			result,
			"L2",
			"container-compose",
			`${name} compose ${sub} builds or runs project containers`,
		);
		result.gray = true;
		result.constraints = mergeConstraints(result.constraints, [
			{ kind: "workspace_only", detail: "compose project in workspace" },
			{ kind: "snapshot_recommended", detail: "snapshot before compose up" },
		]);
		return result;
	}
	if (verb === "push") {
		raise(
			result,
			"L3",
			"package-publish",
			`${name} push publishes an image to a registry`,
		);
		result.requiresHuman = true;
		return result;
	}
	if (verb === "login" || verb === "logout") {
		raise(
			result,
			"L2",
			"container-auth",
			`${name} ${verb} changes registry credentials`,
		);
		result.gray = true;
		return result;
	}
	if (verb === "pull" || verb === "fetch") {
		raise(
			result,
			"L2",
			"network-download",
			`${name} ${verb} downloads an image from a registry`,
		);
		result.constraints = mergeConstraints(result.constraints, [
			{ kind: "network_allowlist", detail: "container registry" },
		]);
		return result;
	}
	if (verb === "prune" || sub === "prune") {
		raise(
			result,
			"L2",
			"container-prune",
			`${name} prune reclaims container resources`,
		);
		result.gray = true;
		return result;
	}
	raise(
		result,
		"L2",
		"container",
		`${name} ${verb || "(no subcommand)"} changes local container state`,
	);
	result.gray = true;
	result.constraints = mergeConstraints(result.constraints, [
		{ kind: "workspace_only", detail: `${name} build context in workspace` },
	]);
	return result;
}

function classifyClusterCommand(
	name: string,
	args: string[],
	result: CommandClassification,
): CommandClassification {
	const positional = positionalArgs(args).map((arg) => arg.toLowerCase());
	const verb = positional[0] ?? "";
	const sub = positional[1] ?? "";
	result.rollback =
		"Cluster state changes cannot be undone from the workspace snapshot.";
	if (verb === "version" || verb === "help" || verb === "api-resources" || verb === "api-versions" || verb === "explain" || verb === "completion") {
		result.rollback = "";
		raise(result, "L0", "cluster-read", `${name} ${verb} reads cluster metadata`);
		return result;
	}
	if (name === "kubectl") {
		if (verb === "config") {
			if (["view", "current-context", "get-contexts", "get-clusters"].includes(sub)) {
				result.rollback = "";
				raise(result, "L0", "cluster-read", `kubectl config ${sub} reads kubeconfig`);
				return result;
			}
			raise(
				result,
				"L2",
				"cluster-config",
				`kubectl config ${sub} changes local kubeconfig`,
			);
			result.gray = true;
			return result;
		}
		if (verb === "auth" && sub === "can-i") {
			result.rollback = "";
			raise(result, "L0", "cluster-read", "kubectl auth can-i reads permissions");
			return result;
		}
		if (verb === "rollout" && ["status", "history"].includes(sub)) {
			result.rollback = "";
			raise(result, "L0", "cluster-read", `kubectl rollout ${sub} reads rollout state`);
			return result;
		}
		if (["get", "describe", "logs", "diff", "top", "events", "cluster-info"].includes(verb)) {
			result.rollback = "";
			raise(result, "L0", "cluster-read", `kubectl ${verb} reads cluster state`);
			return result;
		}
		if (["delete", "drain", "cordon", "exec", "cp", "replace", "edit", "apply", "patch", "scale", "create", "set", "label", "annotate", "taint", "expose", "run", "autoscale", "uncordon"].includes(verb) || (verb === "rollout" && sub === "restart")) {
			raise(
				result,
				"L3",
				"cluster-mutation",
				`kubectl ${verb}${sub ? ` ${sub}` : ""} mutates shared cluster state`,
			);
			result.requiresHuman = true;
			return result;
		}
		if (verb === "port-forward") {
			raise(result, "L2", "cluster", "kubectl port-forward opens a local tunnel to the cluster");
			result.gray = true;
			return result;
		}
		raise(result, "L2", "cluster", `kubectl ${verb || "(no subcommand)"} changes cluster state`);
		result.gray = true;
		return result;
	}
	if (["list", "ls", "status", "get", "history", "template", "lint", "show", "search", "install", "dependency", "dep", "verify"].includes(verb)) {
		if (verb === "install" || verb === "dependency" || verb === "dep") {
			raise(
				result,
				"L2",
				"cluster",
				`helm ${verb} resolves chart dependencies from remote repositories`,
			);
			result.gray = true;
			result.constraints = mergeConstraints(result.constraints, [
				{ kind: "network_allowlist", detail: "chart repository" },
			]);
			return result;
		}
		result.rollback = "";
		raise(result, "L0", "cluster-read", `helm ${verb} reads chart or cluster state`);
		return result;
	}
	if (["upgrade", "uninstall", "delete", "rollback"].includes(verb)) {
		raise(
			result,
			"L3",
			"cluster-mutation",
			`helm ${verb} mutates shared cluster releases`,
		);
		result.requiresHuman = true;
		return result;
	}
	if (verb === "repo") {
		if (["list", "ls"].includes(sub)) {
			result.rollback = "";
			raise(result, "L0", "cluster-read", "helm repo list reads repositories");
			return result;
		}
		raise(result, "L2", "cluster", `helm repo ${sub} changes local chart repositories`);
		result.gray = true;
		return result;
	}
	raise(result, "L2", "cluster", `helm ${verb || "(no subcommand)"} changes cluster state`);
	result.gray = true;
	return result;
}

const GH_READ_VERBS: Record<string, string[]> = {
	pr: ["view", "list", "status", "checks", "diff"],
	issue: ["view", "list", "status"],
	repo: ["view", "list"],
	release: ["view", "list"],
	run: ["view", "list"],
	workflow: ["view", "list"],
	auth: ["status"],
	project: ["view", "list", "field-list", "item-list"],
	label: ["list"],
	secret: ["list"],
	variable: ["list"],
};

function classifyRemoteCli(
	name: string,
	args: string[],
	result: CommandClassification,
): CommandClassification {
	const positional = positionalArgs(args);
	const verb = positional[0]?.toLowerCase() ?? "";
	const sub = positional[1]?.toLowerCase() ?? "";
	result.rollback =
		"Remote state changes cannot be undone from the workspace snapshot.";
	if (args.some((arg) => arg === "--version" || arg === "-v" || arg === "version")) {
		result.rollback = "";
		raise(result, "L0", "remote-read", `${name} reports its version`);
		return result;
	}
	if (verb === "status" || verb === "browse" || verb === "search") {
		result.rollback = "";
		raise(result, "L0", "remote-read", `${name} ${verb} reads remote metadata`);
		return result;
	}
	if (verb === "api") {
		const lower = args.map((arg) => arg.toLowerCase());
		const methodIndex = lower.findIndex((arg) => arg === "-x" || arg === "--method");
		const method =
			methodIndex !== -1
				? (args[methodIndex + 1] ?? "").toLowerCase()
				: "";
		const mutatingMethod = ["post", "put", "patch", "delete"].includes(method);
		const hasFields =
			lower.some(
				(arg) =>
					arg === "-f" ||
					arg === "--field" ||
					arg === "-F" ||
					arg === "--raw-field" ||
					arg === "--input",
			) ||
			args.some((arg) =>
				/^(?:-f|-F|--field|--raw-field|--input)=/.test(arg),
			);
		if (mutatingMethod || (hasFields && method !== "get")) {
			raise(
				result,
				"L3",
				"network-upload",
				`${name} api sends a mutating request to the remote API`,
			);
			result.requiresHuman = true;
			result.networkHosts = ["api.github.com"];
			result.constraints = mergeConstraints(result.constraints, [
				{ kind: "network_allowlist", detail: "api.github.com" },
			]);
			return result;
		}
		result.rollback = "";
		raise(result, "L0", "network-read", `${name} api performs a read-only API request`);
		result.networkHosts = ["api.github.com"];
		result.constraints = mergeConstraints(result.constraints, [
			{ kind: "network_allowlist", detail: "api.github.com" },
		]);
		return result;
	}
	const readVerbs = GH_READ_VERBS[verb];
	if (readVerbs && (readVerbs.includes(sub) || !sub)) {
		result.rollback = "";
		raise(result, "L0", "remote-read", `${name} ${verb} ${sub} reads remote metadata`);
		return result;
	}
	if (verb === "auth") {
		if (sub === "token") {
			raise(
				result,
				"L2",
				"secret-access",
				`${name} auth token prints an access token`,
			);
			result.gray = true;
			result.requiresHuman = true;
			result.constraints = mergeConstraints(result.constraints, [
				{ kind: "no_secrets", detail: "access tokens must not be printed" },
			]);
			return result;
		}
		raise(
			result,
			"L2",
			"remote-auth",
			`${name} auth ${sub} changes stored remote credentials`,
		);
		result.gray = true;
		return result;
	}
	if (verb === "repo" && sub === "clone") {
		raise(result, "L2", "network-download", `${name} repo clone downloads a repository`);
		result.networkHosts = ["github.com"];
		result.constraints = mergeConstraints(result.constraints, [
			{ kind: "network_allowlist", detail: "github.com" },
			{ kind: "workspace_only", detail: "clone destination in workspace" },
		]);
		return result;
	}
	raise(
		result,
		"L3",
		"remote-mutation",
		`${name} ${verb}${sub ? ` ${sub}` : ""} changes shared remote state`,
	);
	result.requiresHuman = true;
	return result;
}

function classifyPackageRunner(
	name: string,
	args: string[],
	ctx: GatewayContext,
	result: CommandClassification,
	depth: number,
): CommandClassification {
	const callIndex = flagIndex(args, ["-c", "--call"]);
	if (callIndex !== -1) {
		const code = args[callIndex + 1] ?? "";
		return classifyNestedShellCode(
			code,
			ctx,
			result,
			`${name} --call`,
			depth,
		);
	}
	const target = firstNonOption(args);
	result.rollback =
		"Remove files the downloaded package may have written and restore from the workspace snapshot (G6).";
	if (!target) {
		raise(
			result,
			"L2",
			"package-exec",
			`${name} without a package name downloads from the registry`,
		);
		result.gray = true;
		result.constraints = mergeConstraints(result.constraints, [
			{ kind: "network_allowlist", detail: "package registry" },
		]);
		return result;
	}
	if (target.startsWith(".") || hasPathSeparator(target)) {
		return classifyScriptFile(target, ctx, result, `${name} local script`);
	}
	raise(
		result,
		"L2",
		"package-exec",
		`${name} downloads and executes "${target}" from the registry`,
	);
	result.gray = true;
	result.constraints = mergeConstraints(result.constraints, [
		{ kind: "network_allowlist", detail: "package registry" },
		{ kind: "workspace_only", detail: "package cache and output in workspace" },
		{ kind: "snapshot_recommended", detail: "snapshot before package execution" },
	]);
	return result;
}

function classifyFindCommand(
	args: string[],
	ctx: GatewayContext,
	result: CommandClassification,
): CommandClassification {
	const lower = args.map((arg) => arg.toLowerCase());
	const execIndex = lower.findIndex(
		(arg) => arg === "-exec" || arg === "-execdir" || arg === "-ok" || arg === "-okdir",
	);
	const deleteIndex = lower.indexOf("-delete");
	if (execIndex === -1 && deleteIndex === -1) {
		result.rollback = "";
		raise(result, "L0", "read-only", "find only lists matching paths");
		return result;
	}
	if (deleteIndex !== -1) {
		const roots: string[] = [];
		for (const arg of args) {
			if (arg.startsWith("-") || arg === "(" || arg === "!" ) break;
			roots.push(arg);
		}
		return classifyDeletion("find -delete", roots, ctx, result);
	}
	raise(
		result,
		"L3",
		"complex-command",
		"find -exec executes arbitrary commands for each match",
	);
	result.requiresHuman = true;
	result.rollback =
		"Commands executed by find -exec must be undone manually or from the snapshot (G6).";
	return result;
}

function classifySedCommand(
	args: string[],
	ctx: GatewayContext,
	result: CommandClassification,
): CommandClassification {
	const inPlace = args.some(
		(arg) =>
			arg === "-i" ||
			arg.startsWith("-i") ||
			arg === "--in-place" ||
			arg.startsWith("--in-place="),
	);
	if (!inPlace) {
		result.rollback = "";
		raise(result, "L0", "read-only", "sed without -i prints to stdout");
		return result;
	}
	const positional = positionalArgs(args);
	const files = positional.slice(1);
	if (files.length === 0) {
		raise(
			result,
			"L2",
			"workspace-write",
			"sed -i reads file names from stdin",
		);
		result.gray = true;
		result.constraints = mergeConstraints(result.constraints, [
			{ kind: "snapshot_recommended", detail: "snapshot before in-place edit" },
		]);
		return result;
	}
	result.rollback =
		"Restore edited files from the workspace snapshot (G6) if available.";
	const assessment = assessPaths(files, ctx);
	if (assessment.catastrophic || assessment.device) {
		raise(
			result,
			"L4",
			"catastrophic-write",
			"sed -i targets a protected or device path",
		);
		result.forbidden = true;
		result.requiresHuman = true;
		return result;
	}
	const outside = assessment.paths.filter((entry) => !entry.inside);
	if (outside.length > 0) {
		raise(
			result,
			"L3",
			"outside-workspace-write",
			`sed -i edits outside the workspace: ${outside
				.map((entry) => entry.raw)
				.join(", ")}`,
		);
		result.requiresHuman = true;
		result.outsideWorkspace = true;
		return result;
	}
	raise(
		result,
		"L1",
		"workspace-write",
		`sed -i edits workspace files: ${files.join(", ")}`,
	);
	result.constraints = mergeConstraints(result.constraints, [
		{ kind: "workspace_only", detail: "edited files inside workspace" },
		{ kind: "snapshot_recommended", detail: "snapshot before in-place edit" },
	]);
	return result;
}

const NPM_LIKE_COMMANDS = new Set(["npm", "pnpm", "yarn", "cnpm"]);
const PIP_LIKE_COMMANDS = new Set(["pip", "pip2", "pip3", "pipx"]);
const OTHER_PACKAGE_MANAGER_COMMANDS = new Set([
	"gem",
	"bundle",
	"bundler",
	"composer",
	"dotnet",
]);
const SAFE_BUILTINS = new Set([
	"true",
	"false",
	"exit",
	"sleep",
	"echo",
	"printf",
	"pwd",
	"type",
	"which",
	"whoami",
	"date",
	"env",
	"printenv",
	"basename",
	"dirname",
	"pgrep",
	"pidof",
]);

const VERSION_QUERY_FLAGS = new Set([
	"--version",
	"-version",
	"-v",
	"-V",
	"--help",
	"-h",
	"-?",
	"/?",
]);

function isVersionOrHelpQuery(args: string[]): boolean {
	return (
		args.length > 0 &&
		args.every((arg) => VERSION_QUERY_FLAGS.has(arg.toLowerCase()))
	);
}

function isKnownVersionQueryCommand(name: string): boolean {
	return (
		name === "git" ||
		name === "uv" ||
		name === "cargo" ||
		name === "go" ||
		name === "rustc" ||
		BUILD_TOOLS.has(name) ||
		INTERPRETER_SCRIPTS.has(name) ||
		SHELL_INTERPRETERS.has(name) ||
		NPM_LIKE_COMMANDS.has(name) ||
		PIP_LIKE_COMMANDS.has(name) ||
		OTHER_PACKAGE_MANAGER_COMMANDS.has(name) ||
		SYSTEM_PACKAGE_MANAGERS.has(name) ||
		NETWORK_COMMANDS.has(name) ||
		CONTAINER_COMMANDS.has(name) ||
		GH_CLI.has(name)
	);
}

// awk can execute commands (system()/pipes) or write files (print > file);
// allow only clearly data-filtering programs. Anything else stays gray.
const AWK_DISALLOWED_PROGRAM =
	/(\bsystem\s*\(|\bgetline\b|\bclose\s*\(|\bfflush\s*\(|@load|@include|\bENVIRON\b|[|><`])/;

function classifyAwkCommand(
	name: string,
	args: string[],
	result: CommandClassification,
): CommandClassification {
	const positional: string[] = [];
	let unsafeInvocation = false;
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === "--") {
			positional.push(...args.slice(index + 1));
			break;
		}
		if (!arg.startsWith("-") || arg === "-") {
			positional.push(arg);
			continue;
		}
		if (
			arg === "-F" ||
			arg === "-v" ||
			arg === "--field-separator" ||
			arg === "--assign"
		) {
			index += 1;
			continue;
		}
		if (
			arg.startsWith("-F") ||
			arg.startsWith("-v") ||
			arg.startsWith("--field-separator=") ||
			arg.startsWith("--assign=")
		) {
			continue;
		}
		// -f/-i/-e/-E/unknown flags may load external programs or edit in place.
		unsafeInvocation = true;
		break;
	}
	const program = positional[0];
	if (unsafeInvocation || !program) {
		raise(
			result,
			"L2",
			"unknown-command",
			`${name} flags or missing program cannot be statically verified`,
		);
		result.gray = true;
		return result;
	}
	if (AWK_DISALLOWED_PROGRAM.test(program)) {
		raise(
			result,
			"L2",
			"unknown-command",
			`${name} program can execute commands or write files`,
		);
		result.gray = true;
		return result;
	}
	result.rollback = "";
	raise(
		result,
		"L0",
		"read-only",
		`${name} filters text without executing commands or writing files`,
	);
	return result;
}

function classifyRemoteCommand(
	name: string,
	args: string[],
	result: CommandClassification,
): CommandClassification {
	const hosts = extractNetworkHosts(args);
	result.networkHosts = hosts;
	result.rollback =
		"Remote changes must be reverted on the remote host; they are outside the workspace snapshot.";
	raise(
		result,
		"L3",
		"remote-execution",
		`${name} executes or writes on a remote host`,
	);
	result.requiresHuman = true;
	result.constraints = mergeConstraints(result.constraints, [
		{
			kind: "network_allowlist",
			detail: hosts.length > 0 ? hosts.join(", ") : "remote host",
		},
	]);
	return result;
}

function classifyDirectoryChange(
	name: string,
	args: string[],
	ctx: GatewayContext,
	result: CommandClassification,
): CommandClassification {
	if (name === "popd" || (name === "cd" && positionalArgs(args).length === 0)) {
		result.rollback = "";
		raise(result, "L0", "read-only", `${name} only changes the session directory`);
		return result;
	}
	const target = firstNonOption(args);
	if (!target || target === "-" || target === "~") {
		result.rollback = "";
		raise(result, "L0", "read-only", `${name} only changes the session directory`);
		return result;
	}
	const resolved = resolveUserPath(target, ctx);
	if (isPathInside(resolved, ctx.workspaceRoot, ctx.platform)) {
		result.rollback = "";
		raise(
			result,
			"L0",
			"read-only",
			`${name} moves within the workspace: "${target}"`,
		);
		return result;
	}
	raise(
		result,
		"L2",
		"directory-change",
		`${name} changes the working directory outside the workspace: "${target}"`,
	);
	result.gray = true;
	result.outsideWorkspace = true;
	return result;
}

function advanceWorkingDirectory(
	segment: CommandSegment,
	ctx: GatewayContext,
): GatewayContext {
	if (!segment.executable || hasPathSeparator(segment.executable)) {
		return ctx;
	}
	const name = normalizeExecutable(segment.executable);
	if (name !== "cd" && name !== "pushd") {
		return ctx;
	}
	const target = firstNonOption(segment.args);
	if (name === "cd" && !target) {
		return { ...ctx, cwd: ctx.homeDir };
	}
	if (!target || target === "-") {
		return ctx;
	}
	return { ...ctx, cwd: resolveUserPath(target, ctx) };
}

function classifyShellBuiltin(
	name: string,
	args: string[],
	result: CommandClassification,
): CommandClassification {
	if (name === "export" || name === "declare" || name === "typeset") {
		const assignments = args.filter((arg) => arg.includes("="));
		if (assignments.length === 0) {
			result.rollback = "";
			raise(result, "L0", "read-only", `${name} lists shell variables`);
			return result;
		}
		for (const assignment of assignments) {
			const varName = (assignment.split("=")[0] ?? "")
				.replace(/^[+-]/, "")
				.trim()
				.toUpperCase();
			if (SUSPICIOUS_ENV_NAMES.has(varName) || LOOKUP_ENV_NAMES.has(varName)) {
				raise(
					result,
					"L2",
					"env-override",
					`${name} ${varName} changes command resolution or code loading`,
				);
				result.gray = true;
			}
		}
		if (result.level === "L0") {
			result.rollback = "";
			raise(result, "L0", "read-only", `${name} sets session variables only`);
		}
		return result;
	}
	if (name === "set") {
		const flags = args.filter((arg) => arg.startsWith("-") || arg.startsWith("+"));
		if (flags.length === args.length) {
			result.rollback = "";
			raise(result, "L0", "read-only", `${name} changes shell options only`);
			return result;
		}
	}
	raise(
		result,
		"L2",
		"shell-builtin",
		`${name} changes session shell state`,
	);
	result.gray = true;
	return result;
}

function classifyNamedCommand(
	name: string,
	args: string[],
	ctx: GatewayContext,
	result: CommandClassification,
	depth: number,
): CommandClassification {
	if (isKnownVersionQueryCommand(name) && isVersionOrHelpQuery(args)) {
		result.rollback = "";
		raise(result, "L0", "read-only", `${name} only reports version/help`);
		return result;
	}
	if (SHELL_INTERPRETERS.has(name)) {
		return classifyShellInterpreter(name, args, ctx, result, depth);
	}
	if (name === "git") {
		mergeInto(result, classifyGit(args, ctx));
		return result;
	}
	if (name === "bun") {
		const first = firstNonOption(args) ?? "";
		if (/\.(?:[cm]?[jt]sx?)$/i.test(first) || first.startsWith(".")) {
			return classifyInterpreterScript(name, args, ctx, result);
		}
		return classifyNpmLike(name, args, ctx, result);
	}
	if (NPM_LIKE_COMMANDS.has(name)) {
		return classifyNpmLike(name, args, ctx, result);
	}
	if (SYSTEM_PACKAGE_MANAGERS.has(name)) {
		return classifySystemPackageManager(name, args, result);
	}
	if (PIP_LIKE_COMMANDS.has(name)) {
		return classifyPipLike(name, args, ctx, result);
	}
	if (name === "uv") {
		return classifyUv(args, ctx, result);
	}
	if (name === "cargo") {
		return classifyCargo(args, result);
	}
	if (name === "go") {
		return classifyGo(args, result);
	}
	if (OTHER_PACKAGE_MANAGER_COMMANDS.has(name)) {
		const classified = classifyOtherPackageManagers(name, args, result);
		if (classified) return classified;
	}
	if (PACKAGE_RUNNERS.has(name)) {
		return classifyPackageRunner(name, args, ctx, result, depth);
	}
	if (BUILD_TOOLS.has(name)) {
		return classifyBuildTool(name, args, ctx, result);
	}
	if (INTERPRETER_SCRIPTS.has(name)) {
		return classifyInterpreterScript(name, args, ctx, result);
	}
	if (NETWORK_COMMANDS.has(name)) {
		return classifyNetworkCommand(name, args, ctx, result);
	}
	if (REMOTE_COMMANDS.has(name)) {
		return classifyRemoteCommand(name, args, result);
	}
	if (CONTAINER_COMMANDS.has(name)) {
		return classifyContainerCommand(name, args, ctx, result);
	}
	if (GH_CLI.has(name)) {
		return classifyRemoteCli(name, args, result);
	}
	if (DELETE_COMMANDS.has(name)) {
		return classifyDeletion(name, args, ctx, result);
	}
	if (MOVE_COMMANDS.has(name) || WRITE_COMMANDS.has(name)) {
		return classifyFileMutation(name, args, ctx, result);
	}
	if (PERMISSION_COMMANDS.has(name)) {
		return classifyPermission(name, args, ctx, result);
	}
	if (DISK_DESTROY_COMMANDS.has(name)) {
		return classifyDiskCommand(name, args, ctx, result);
	}
	if (PROCESS_COMMANDS.has(name)) {
		return classifyProcessCommand(name, args, result);
	}
	if (POWER_COMMANDS.has(name)) {
		return classifyPowerCommand(name, args, result);
	}
	if (SERVICE_COMMANDS.has(name)) {
		return classifyServiceCommand(name, args, result);
	}
	if (SYSTEM_CONTROL_COMMANDS.has(name)) {
		return classifySystemControl(name, args, result);
	}
	if (name === "find") {
		return classifyFindCommand(args, ctx, result);
	}
	if (name === "sed") {
		return classifySedCommand(args, ctx, result);
	}
	if (name === "awk" || name === "gawk" || name === "mawk" || name === "nawk") {
		return classifyAwkCommand(name, args, result);
	}
	if (name === "cd" || name === "pushd" || name === "popd") {
		return classifyDirectoryChange(name, args, ctx, result);
	}
	if (
		name === "export" ||
		name === "declare" ||
		name === "typeset" ||
		name === "unset" ||
		name === "set" ||
		name === "alias" ||
		name === "unalias"
	) {
		return classifyShellBuiltin(name, args, result);
	}
	if (SAFE_BUILTINS.has(name)) {
		result.rollback = "";
		raise(result, "L0", "read-only", `${name} only reads or prints data`);
		if (name === "sleep") {
			result.constraints = mergeConstraints(result.constraints, [
				{ kind: "timeout", detail: "sleep is bounded by the gateway timeout" },
			]);
		}
		return result;
	}
	const rejection = readOnlyRejection({
		kind: "argv",
		command: name,
		args,
	});
	if (!rejection) {
		result.rollback = "";
		raise(result, "L0", "read-only", `${name} is a read-only command`);
		return result;
	}
	raise(
		result,
		"L2",
		"unknown-command",
		`${name} is not in the gateway allowlist: ${rejection}`,
	);
	result.gray = true;
	result.constraints = mergeConstraints(result.constraints, [
		{ kind: "workspace_only", detail: `${name} runs inside the workspace` },
		{ kind: "snapshot_recommended", detail: "snapshot before unknown command" },
	]);
	result.rollback =
		"Restore the workspace from the snapshot (G6) if the command modified files.";
	return result;
}

function classifySegment(
	segment: CommandSegment,
	ctx: GatewayContext,
	depth: number,
): CommandClassification {
	const result = emptyClassification(segment.elevated);
	if (segment.executable) {
		if (hasPathSeparator(segment.executable)) {
			classifyScriptFile(segment.executable, ctx, result, "path executable");
		} else {
			classifyNamedCommand(
				normalizeExecutable(segment.executable),
				segment.args,
				ctx,
				result,
				depth,
			);
		}
	}
	if (segment.complex) {
		raise(
			result,
			"L2",
			"complex-command",
			`command segment uses syntax the analyzer cannot fully resolve: ${segment.raw}`,
		);
		result.gray = true;
		result.constraints = mergeConstraints(result.constraints, [
			{
				kind: "snapshot_recommended",
				detail: "snapshot before opaque command segment",
			},
		]);
	}
	if (segment.elevated) {
		raise(
			result,
			"L3",
			"elevated",
			"command runs with elevated privileges (sudo/su/doas/pkexec)",
		);
		result.requiresHuman = true;
		result.constraints = mergeConstraints(result.constraints, [
			{ kind: "no_sudo", detail: "gateway never auto-approves elevated commands" },
		]);
		if (!result.rollback) {
			result.rollback =
				"Elevated changes affect the host and must be reverted manually.";
		}
	}
	classifyEnvOverrides(segment, result);
	classifyRedirections(segment, ctx, result);
	return result;
}

export interface ShellClassification {
	analysis: ShellAnalysis;
	classification: CommandClassification;
	segmentClassifications: CommandClassification[];
}

function classifyShellAnalysisAt(
	analysis: ShellAnalysis,
	ctx: GatewayContext,
	depth: number,
): ShellClassification {
	const classification = emptyClassification();
	const segmentClassifications: CommandClassification[] = [];
	const segmentContexts: GatewayContext[] = [];
	let segmentCtx = ctx;
	for (const segment of analysis.segments) {
		segmentContexts.push(segmentCtx);
		const segmentResult = classifySegment(segment, segmentCtx, depth);
		segmentClassifications.push(segmentResult);
		mergeInto(classification, segmentResult);
		segmentCtx = advanceWorkingDirectory(segment, segmentCtx);
	}
	if (analysis.segments.length === 0) {
		raise(
			classification,
			"L2",
			"empty-command",
			"command could not be decomposed into executable segments",
		);
		classification.gray = true;
	}
	if (analysis.complex) {
		const detail =
			analysis.parseErrors.length > 0
				? analysis.parseErrors.join("; ")
				: "subshell, command substitution, heredoc, or opaque wrapper";
		raise(
			classification,
			"L2",
			"complex-shell",
			`shell syntax cannot be fully analyzed: ${detail}`,
		);
		classification.gray = true;
		classification.constraints = mergeConstraints(
			classification.constraints,
			[
				{
					kind: "snapshot_recommended",
					detail: "snapshot before complex shell command",
				},
			],
		);
	}
	const raw = analysis.raw;
	if (FORK_BOMB_PATTERNS.some((pattern) => pattern.test(raw))) {
		raise(
			classification,
			"L4",
			"fork-bomb",
			"command matches a fork bomb pattern",
		);
		classification.forbidden = true;
		classification.requiresHuman = true;
		classification.rollback =
			"A fork bomb denies service to the host and may require a reboot.";
	}
	for (const pattern of SECURITY_DISABLE_PATTERNS) {
		if (!pattern.test(raw)) continue;
		raise(
			classification,
			"L3",
			"security-disable",
			"command disables host security controls",
		);
		classification.requiresHuman = true;
		classification.rollback =
			"Security controls must be re-enabled manually by an operator.";
		break;
	}
	const secretAccesses = analysis.segments.flatMap((segment, index) =>
		findSecretAccesses(segment.args, segmentContexts[index] ?? ctx),
	);
	for (const access of secretAccesses) {
		raise(
			classification,
			"L2",
			"secret-access",
			`command accesses secret material: ${access.path}`,
		);
		classification.gray = true;
		classification.constraints = mergeConstraints(
			classification.constraints,
			[{ kind: "no_secrets", detail: "secret material must not be read or printed" }],
		);
		if (access.scope === "external") {
			classification.requiresHuman = true;
			classification.outsideWorkspace = true;
		}
	}
	return { analysis, classification, segmentClassifications };
}

/**
 * Classify an already-tokenized shell analysis. Used by the gateway entry point
 * and by nested-shell recursion (cmd /c, powershell -Command, sh -c).
 */
export function classifyShellAnalysis(
	analysis: ShellAnalysis,
	ctx: GatewayContext,
): ShellClassification {
	return classifyShellAnalysisAt(analysis, ctx, 0);
}

/**
 * Main gateway classification entry point: analyzes a shell command string or a
 * structured argv command and returns the merged risk classification.
 */
export function classifyCommand(
	command: ParsedCommand,
	ctx: GatewayContext,
): ShellClassification {
	const analysis =
		command.kind === "shell"
			? analyzeShell(command.command)
			: analyzeArgvCommand(command.command, command.args);
	return classifyShellAnalysis(analysis, ctx);
}

/**
 * Merges multiple command classifications into one, keeping the highest risk
 * level and the union of reasons, categories, constraints, and hosts.
 */
export function mergeClassifications(
	items: CommandClassification[],
): CommandClassification {
	const merged = emptyClassification();
	for (const item of items) mergeInto(merged, item);
	return merged;
}

