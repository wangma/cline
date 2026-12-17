import { describe, expect, it } from "vitest";
import {
	APPROVAL_MODES,
	parseApprovalMode,
	shouldAutoApproveTool,
} from "./approval-policy";

const oneCommand = (
	mode: Parameters<typeof shouldAutoApproveTool>[0],
	command: string,
) => shouldAutoApproveTool(mode, "run_commands", { commands: [command] });

const expectAuto = (
	mode: Parameters<typeof shouldAutoApproveTool>[0],
	tool: string,
	input: unknown,
) => expect(shouldAutoApproveTool(mode, tool, input).autoApprove).toBe(true);

const expectAsk = (
	mode: Parameters<typeof shouldAutoApproveTool>[0],
	tool: string,
	input: unknown,
) => expect(shouldAutoApproveTool(mode, tool, input).autoApprove).toBe(false);

describe("approval modes", () => {
	it("parses exactly the four supported mode names", () => {
		expect(APPROVAL_MODES).toEqual([
			"manual",
			"non-command",
			"safe-commands",
			"all-except-risky",
		]);
		for (const mode of APPROVAL_MODES) {
			expect(parseApprovalMode(mode)).toBe(mode);
		}
		expect(parseApprovalMode("auto")).toBeUndefined();
		expect(parseApprovalMode("")).toBeUndefined();
		expect(parseApprovalMode(undefined)).toBeUndefined();
		expect(parseApprovalMode(true)).toBeUndefined();
	});

	it("manual mode asks for every tool, including non-command tools", () => {
		expectAsk("manual", "read_file", { path: "README.md" });
		expectAsk("manual", "run_commands", { commands: ["ls"] });
	});

	it("non-command mode auto-approves non-command tools only", () => {
		expectAuto("non-command", "read_file", { path: "README.md" });
		expectAuto("non-command", "write_file", { path: "a.ts", content: "x" });
		expectAsk("non-command", "run_commands", { commands: ["ls"] });
	});
});

describe("safe-commands mode (B)", () => {
	it("auto-approves non-command tools and simple read-only commands", () => {
		expectAuto("safe-commands", "read_file", { path: "README.md" });
		const safe = [
			"ls -la",
			"pwd",
			"cat README.md",
			'cat "file name.txt"',
			"cat 'a;b'",
			"echo \"a > b\"",
			"grep -n foo src/app.ts",
			"rg foo src",
			'find . -name "*.ts"',
			"sort file.txt",
			"git status --short",
			"git diff --stat",
			"git log --oneline -5",
			"git -C repo status",
			"git branch -a",
			"git stash list",
			"git remote -v",
			"git config --get user.name",
			"node --version",
			"python3 --version",
		];
		for (const command of safe) {
			expect(oneCommand("safe-commands", command).autoApprove, command).toBe(
				true,
			);
		}
		expectAuto("safe-commands", "run_commands", {
			commands: [{ command: "ls", args: ["-la"] }],
		});
		expectAuto("safe-commands", "run_commands", {
			commands: ["ls", "git status", "pwd"],
		});
	});

	it("asks for non-read-only, unsafe, or unparseable commands", () => {
		const unsafe = [
			"rm -rf build",
			"/bin/ls",
			"sudo ls",
			"FOO=1 ls",
			"npm test",
			"mkdir build",
			"node script.js",
			"node -e \"process.exit(0)\"",
			"sed -n 1p file",
			"git add .",
			"git commit -m x",
			"git push origin main",
			"git branch new-branch",
			"git branch -D old",
			"git stash drop",
			"git config user.name x",
			"git log --output=out.patch",
			"git diff --ext-diff",
			"git -c core.pager=sh status",
			"sort -o out.txt in.txt",
			"sort --compress-program=sh in.txt",
			"rg --pre=sh foo .",
			"rg -z foo .",
			"find . -delete",
			"find . -exec rm {} +",
			"find . -fprint out.txt",
			"ls | head",
			"ls > out.txt",
			"ls && pwd",
			"ls; pwd",
			"ls $(pwd)",
			"ls `pwd`",
			"echo $HOME",
			"echo \"$HOME\"",
			"echo \"$(pwd)\"",
			"# comment",
			"",
		];
		for (const command of unsafe) {
			expect(oneCommand("safe-commands", command).autoApprove, command).toBe(
				false,
			);
		}
		expectAuto("safe-commands", "run_commands", {
			commands: [{ command: "ls", args: ["-la"] }],
		});
		expectAsk("safe-commands", "run_commands", {
			commands: [{ command: "rm", args: ["-rf", "build"] }],
		});
		expectAsk("safe-commands", "run_commands", {
			commands: [{ command: "/bin/ls", args: [] }],
		});
		expectAsk("safe-commands", "run_commands", { commands: ["ls", "rm -rf x"] });
		expectAsk("safe-commands", "run_commands", {});
		expectAsk("safe-commands", "run_commands", { commands: [] });
		expectAsk("safe-commands", "run_commands", { commands: [42] });
		expectAsk("safe-commands", "run_commands", { commands: ["   "] });
	});
});

describe("all-except-risky mode (C)", () => {
	it("auto-approves non-command tools and ordinary simple commands", () => {
		expectAuto("all-except-risky", "read_file", { path: "README.md" });
		expectAuto("all-except-risky", "write_file", { path: "a.ts", content: "x" });
		const safe = [
			"ls -la",
			"pwd",
			"cat README.md",
			"mkdir build",
			"touch new-file.txt",
			"cp a.txt b.txt",
			"npm test",
			"npm install",
			"npm run build",
			"python3 script.py",
			"node server.js",
			"python3 --version",
			"node --version",
			"git status",
			"git log --oneline -5",
			"git add .",
			"git commit -m test",
			"git push origin main",
			"git stash list",
			"git config --get user.name",
			"find . -name \"*.ts\"",
			"grep -rn foo .",
			"sed -n 1p file.txt",
			"tar -tf archive.tar",
			"curl https://example.com",
			"wget --spider https://example.com",
			"echo \"rm -rf /\"",
			"printf 'a && b'",
			"echo rm",
			"echo \\$HOME",
		];
		for (const command of safe) {
			expect(oneCommand("all-except-risky", command).autoApprove, command).toBe(
				true,
			);
		}
		expectAuto("all-except-risky", "run_commands", {
			commands: [{ command: "ls", args: ["-la"] }],
		});
	});

	it("asks for destructive, privileged, or opaque commands", () => {
		const risky = [
			"rm -rf build",
			"rm file.txt",
			"/bin/rm file.txt",
			"rmdir empty",
			"del file.txt",
			"Remove-Item file.txt",
			"shred file.txt",
			"mv a b",
			"dd if=/dev/zero of=disk.img",
			"mkfs.ext4 /dev/sda1",
			"diskpart",
			"sudo ls",
			"su root",
			"doas ls",
			"xargs rm",
			"env ls",
			"timeout 5 ls",
			"nohup npm test",
			"bash -c 'ls'",
			"sh script.sh",
			"zsh",
			"cmd /c del file.txt",
			"powershell -Command Remove-Item file.txt",
			"eval ls",
			"source script.sh",
			"npx some-tool",
			"bunx some-tool",
			"ssh host ls",
			"rsync -a src/ dst/",
			"chmod -R 777 .",
			"chown -R user:user .",
			"icacls file /grant Everyone:F",
			"systemctl restart app",
			"service nginx stop",
			"kill 123",
			"pkill node",
			"shutdown now",
			"reboot",
			"apt-get install x",
			"brew install x",
			"git clean -fdx",
			"git reset --hard HEAD~1",
			"git checkout -- file.txt",
			"git checkout .",
			"git restore file.txt",
			"git branch -D old",
			"git branch -m old new",
			"git push --force",
			"git push --force-with-lease",
			"git stash drop",
			"git stash clear",
			"git reflog expire --expire=now --all",
			"git gc --prune=now",
			"git worktree remove wt",
			"git submodule deinit sub",
			"git remote remove origin",
			"git config --unset user.name",
			"git -c core.pager=sh status",
			"git --exec-path=/tmp status",
			"find . -delete",
			"find . -exec rm {} +",
			"find . -fprintf out.txt x",
			"sed -i s/a/b/ file.txt",
			"perl -pi -e s/a/b/ file.txt",
			"curl -o out.html https://example.com",
			"curl -O https://example.com/file",
			"wget https://example.com/file",
			"tar -xf archive.tar",
			"tar -czf archive.tar dir",
			"npm publish",
			"npm exec some-tool",
			"pip uninstall package",
			"python3 -m pip uninstall package",
			"python3 -c \"print(1)\"",
			"python3 -uc 'print(1)'",
			"node -e \"process.exit(0)\"",
			"node -pe 'process.version'",
			"node --eval=process.exit(0)",
			"bun -e \"process.exit(0)\"",
			"perl -e 'print 1'",
			"perl -ne 'print' file.txt",
			"ruby -pe 'puts $_' file.txt",
			"php -r 'echo 1;'",
			"docker system prune",
			"kubectl delete pod x",
			"helm uninstall release",
			"reg delete HKCU\\\\Software\\\\X",
			"awk 'BEGIN{system(\"rm x\")}' file.txt",
			"bash",
			"",
		];
		for (const command of risky) {
			expect(
				oneCommand("all-except-risky", command).autoApprove,
				command,
			).toBe(false);
		}
		expectAsk("all-except-risky", "run_commands", {
			commands: [{ command: "rm", args: ["-rf", "build"] }],
		});
	});

	it("fails closed on complex shell syntax and malformed input", () => {
		const complex = [
			"ls && pwd",
			"ls || pwd",
			"ls | grep x",
			"ls; pwd",
			"ls > out.txt",
			"ls >> out.txt",
			"cat < in.txt",
			"ls &",
			"ls\npwd",
			"echo $(pwd)",
			"echo `pwd`",
			"echo \"$(pwd)\"",
			"cat file | tee out.txt",
			"FOO=1 ls",
			"(ls)",
			"{ ls; }",
			"if true; then ls; fi",
			"ls # comment",
		];
		for (const command of complex) {
			expect(
				oneCommand("all-except-risky", command).autoApprove,
				command,
			).toBe(false);
		}
		expectAsk("all-except-risky", "run_commands", {});
		expectAsk("all-except-risky", "run_commands", { commands: [] });
		expectAsk("all-except-risky", "run_commands", { commands: [42] });
		expectAsk("all-except-risky", "run_commands", { commands: ["   "] });
		expectAsk("all-except-risky", "run_commands", { commands: { command: 42 } });
		expectAuto("all-except-risky", "run_commands", { commands: "ls" });
		expectAuto("all-except-risky", "run_commands", { cmd: "ls" });
		expectAuto("all-except-risky", "run_commands", { command: "ls" });
		expectAuto("all-except-risky", "run_commands", [
			{ command: "ls", args: ["-la"] },
		]);
	});
});

