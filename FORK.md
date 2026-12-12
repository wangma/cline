# wangma/cline 自维护发布线

本仓库是 [cline/cline](https://github.com/cline/cline) 的 fork，按
[wangma/fork-playbook](https://github.com/wangma/fork-playbook) 的规则维护：
**任何人只依赖本仓库，就能复现构建并拿到可运行的 VS Code 扩展，不需要访问上游仓库或上游 release。**

## 1. 发布线

| 项目 | 值 |
| --- | --- |
| 权威发布分支 | `internal-build`（本地提交、tag、release 都基于它） |
| `main` | 只作为上游镜像，不承载本地实现 |
| 上游 remote | `upstream` → `cline/cline`（经 `https://gh-proxy.org/` 镜像，仅用于同步） |
| 上游基线 | `v4.1.28`（`cbc7d14`） |
| 扩展版本 | `4.1.28`（`apps/vscode/package.json`） |
| CLI 版本 | `3.0.76`（`apps/cli/package.json`） |
| 桌面端版本 | `0.0.51`（internal 通道会加 `-internal.<date>.<commit>` 后缀） |
| 扩展 Release | [cline-vscode-4.1.28-20261212](https://github.com/wangma/cline/releases/tag/cline-vscode-4.1.28-20261212) |
| CLI Release | [cline-cli-windows-x64-20261212](https://github.com/wangma/cline/releases/tag/cline-cli-windows-x64-20261212) |

`internal-build` 已包含 `origin/main` 的全部提交（同步到 `fa6a345`）。
截至 2026-12-12，上游 `cline/cline` 的 main 为 `e75f316`，尚未合并到本发布线；
同步步骤见第 6 节。

## 2. 本地修改清单

相对上游 `v4.1.28`，发布线只有以下本地改动
（完整列表：`git log --oneline v4.1.28..internal-build`）：

| 提交 | 改了什么 | 为什么 |
| --- | --- | --- |
| `feat(desktop): add internal build channel` | `apps/examples/desktop-app` 增加 internal 构建通道：`build-internal.ts`、`internal-version.ts`、`tauri.internal.conf.json`、internal 版本号测试 | 让桌面端可以产出独立于上游发布渠道的内部构建 |
| `chore(fork): adopt wangma release line` | 新增 `FORK.md`、`scripts/fork-build.sh`、`scripts/fork-release.sh`、`.github/workflows/fork-release.yml`；README 增加 fork 说明；`.gitignore` 忽略 `release/`；删除 `apps/vscode/proto/cline/ui.proto` 中一处多余空行 | 按 fork-playbook 建立可复现构建与独立发布线；`ui.proto` 的空行会让 `buf format -w` 在每次 lint 时改写工作树，破坏“构建后工作树不变”的要求 |
| `ci(fork): ...` | 修正 tag 触发工作流：README 恢复改用绝对目录、产物日期从 tag 推导、失败时把构建日志尾部写成 check-run annotation | 首次 Actions 运行在 vsce 成功后因 EXIT trap 的相对路径 `MODULE_NOT_FOUND` 失败；UTC runner 的日期与 tag 不一致 |
| `docs(fork): ...` | 在 `FORK.md` 记录已发布 Release 的下载链接与 SHA-256 | 让文档直接指向可校验的产物 |
| `docs(fork): document the CLI release line` | 新增 `scripts/fork-build-cli.sh`；`FORK.md` 补 CLI 构建命令、CLI release 登记与三端状态表 | CLI 产物此前只记录在 release notes 里，仓库文档没有可复现的构建入口 |

上游 LICENSE（MIT）与来源说明保持不变；所有本地改动都可以通过 git 历史识别。

## 3. 环境要求

- Linux（已在 Orange Pi 5 Plus / aarch64 验证；x86_64 同样适用）
- Windows 10/11 x64（已验证 CLI 自包含构建，见第 4 节 “CLI 端”；VSIX 构建未在 Windows 上验证）
- Bun 1.4.2（包管理与任务运行）
- Node.js >= 22（esbuild 目标运行时；VS Code 扩展宿主也运行在 Node 上）
- 建议 8 核、16 GB 内存、10 GB 空闲磁盘；生产打包（esbuild minify）在 8 核 ARM 上约需 10–20 分钟

依赖由根目录 `bun.lock` 锁定。首次构建需要访问 npm registry；
默认源不可用时，可指定镜像后重试：

```bash
BUN_CONFIG_REGISTRY=https://registry.npmmirror.com bun install --frozen-lockfile
```

`better-sqlite3` 的原生 `.node` 二进制由安装脚本下载预编译包；若下载失败，
可从源码构建（需要 python3 / make / g++）：

```bash
npm_config_build_from_source=true bun install --frozen-lockfile
```

构建脚本不包含任何 `git clone` / `git pull` 上游仓库的动作，也不依赖上游 release。

### 提交前钩子：gitleaks

仓库启用了 husky + gitleaks 的密钥扫描（`.husky/pre-commit`、`.gitleaks.toml`）。
未安装 `gitleaks` 时 `git commit` 会直接失败。Linux 安装（以 aarch64 为例）：

```bash
VER=8.30.1
curl -sSLO "https://github.com/gitleaks/gitleaks/releases/download/v${VER}/gitleaks_${VER}_linux_arm64.tar.gz"
curl -sSLO "https://github.com/gitleaks/gitleaks/releases/download/v${VER}/gitleaks_${VER}_checksums.txt"
grep linux_arm64.tar.gz "gitleaks_${VER}_checksums.txt" | sha256sum -c -
tar xzf "gitleaks_${VER}_linux_arm64.tar.gz"
install -m 0755 gitleaks ~/.local/bin/gitleaks   # 需确保 ~/.local/bin 在 PATH 中
gitleaks version
```

macOS 用 `brew install gitleaks`；x86_64 Linux 把 `linux_arm64` 换成 `linux_x64`。
GitHub 资产 CDN 偶尔限速，`curl -C - -O` 可断点续传。

误报处理：优先在代码行尾加 `# gitleaks:allow`（本仓库已有先例），或在
`.gitleaks.toml` 的 `[allowlist]` 中按路径/正则排除；历史提交的指纹写入
`.gitleaksignore`。不要用 `git commit --no-verify` 绕过扫描。

## 4. 一键构建

```bash
bash scripts/fork-build.sh
```

脚本依次执行：`bun install --frozen-lockfile` → `bun run build:sdk` →
校验 `better-sqlite3` 原生二进制 → `vsce package`（内部触发 `check-types`、
`lint`、webview 构建、生产模式 esbuild）。

产物（已被 `.gitignore` 忽略，不提交到 Git）：

```text
release/cline-vscode-4.1.28-<YYYYMMDD>.vsix
release/cline-vscode-4.1.28-<YYYYMMDD>.vsix.sha256
release/build-info.txt
```

手动等价步骤：

```bash
bun install --frozen-lockfile
bun run build:sdk
cd apps/vscode
node scripts/marketplace-readme.mjs swap-in
trap 'node scripts/marketplace-readme.mjs restore' EXIT
CLINE_ENVIRONMENT=production ./node_modules/.bin/vsce package \
  --no-dependencies --allow-package-secrets sendgrid \
  --out ../../release/cline-vscode-4.1.28-$(date +%Y%m%d).vsix
```

### 校验

```bash
cd release && sha256sum -c cline-vscode-*.vsix.sha256
```

### 安装

```bash
code --install-extension release/cline-vscode-*.vsix --force
```

### CLI 端（独立可执行文件）

CLI 是独立的发布线：版本取自 `apps/cli/package.json`（当前 `3.0.76`），
tag 命名 `cline-cli-<os>-<arch>-<version>-<YYYYMMDD>`。

```bash
bash scripts/fork-build-cli.sh            # 只构建宿主平台（默认）
bash scripts/fork-build-cli.sh --all      # 交叉编译全部 6 个目标
```

脚本依次执行 `bun install --frozen-lockfile`（`--skip-install` 可跳过）→
`bun apps/cli/script/build.ts`（内部会 `bun run build:sdk`，`--skip-sdk-build` 可跳过），
然后把 `apps/cli/dist/cli-<os>-<arch>/bin/cline[.exe]` 收集为：

```text
release/cline-cli-<os>-<arch>-3.0.76-<YYYYMMDD>[.exe]
release/cline-cli-<os>-<arch>-3.0.76-<YYYYMMDD>[.exe].sha256
release/build-info-cli.txt
```

`--all` 会自动追加 `--install-native-variants`，因为交叉编译需要所有平台的
OpenTUI 原生包。只有宿主平台的二进制会跑 `--version` 与
`hub start/status/stop` 冒烟测试；交叉编译出来的目标必须在真实平台上自测。

Windows x64 上的等价命令（2026-12-12 的 Release 就是这样产出的）：

```powershell
bun install
bun run build:sdk
bun -F @cline/cli build:platforms:single
# 产物：apps/cli/dist/cli-windows-x64/bin/cline.exe
```

## 5. 发布流程（附注 tag + 脱离上游的 release）

1. 确认一键构建通过、工作树干净。
2. 运行 `bash scripts/fork-release.sh`（只构建并打印后续命令）或
   `bash scripts/fork-release.sh --push`（构建 + 创建附注 tag + 推送分支和 tag）。
3. tag 命名（都必须是附注 tag）：
   - 扩展：`cline-vscode-<version>-<YYYYMMDD>`
   - CLI：`cline-cli-<os>-<arch>-<version>-<YYYYMMDD>`
   - 桌面端（internal 通道）：`cline-desktop-<os>-<version>-<YYYYMMDD>`

   例如 `cline-vscode-4.1.28-20261212`、`cline-cli-windows-x64-3.0.76-20261212`。
4. 推送扩展 tag 后，`.github/workflows/fork-release.yml` 在 GitHub Actions 上重新构建
   VSIX，并用内置 `GITHUB_TOKEN` 创建正式 Release，附上 `.vsix` 与 `.sha256`。
   CLI 与桌面端目前没有工作流，需要手动发布（见下面的 `gh release create`）；
   发布时加 `--latest=false`，否则较新的 CLI release 会抢占仓库的 “latest”。
5. 若 Actions 不可用，用有 `repo` 权限的 PAT 手动发布：

```bash
GH_TOKEN=<token> gh release create cline-vscode-4.1.28-20261212 \
  release/cline-vscode-4.1.28-20261212.vsix \
  release/cline-vscode-4.1.28-20261212.vsix.sha256 \
  --title cline-vscode-4.1.28-20261212 \
  --notes-file release/build-info.txt
```

发布前检查清单见
[fork-playbook](https://github.com/wangma/fork-playbook#发布前检查清单)。

## 6. 同步上游

```bash
git fetch upstream main
git switch internal-build
git merge --no-ff upstream/main      # 或 git rebase upstream/main
bun install --frozen-lockfile
bash scripts/fork-build.sh            # 合并后必须重新验证本地补丁和一键构建
```

禁止 `git reset --hard upstream/main` 覆盖本地实现；上游 release 只作参考，
不能替代本仓库自己的 release。

## 7. 常见问题

- **`vsce` 提示 secret 扫描**：与上游一致，使用
  `--allow-package-secrets sendgrid`；该豁免只针对误报的字符串。
- **`better-sqlite3` 原生二进制缺失**：删除 `apps/vscode/node_modules/better-sqlite3`
  后重新 `bun install`（确认 `trustedDependencies` 的 postinstall 已执行），
  或按第 3 节从源码构建。
- **构建被 OOM kill**：生产 esbuild 需要较大内存，建议 >= 16 GB，
  或临时增加 swap 后重试。
- **`gh-proxy` 不可用**：上游 remote 只用于同步，构建和发布都不依赖它。
- **Actions 未运行**：fork 默认不启用工作流，需要在
  `Settings → Actions → General` 允许工作流，并授予 “Read and write permissions”，
  tag 推送后才会自动创建 Release。
- **CLI 只构建出一个平台**：`bun -F @cline/cli build:platforms:single`（以及
  `scripts/fork-build-cli.sh` 的默认模式）只构建宿主平台；要交叉编译用
  `bash scripts/fork-build-cli.sh --all` 或 `bun -F @cline/cli build:platforms`，
  两者都会先安装所有平台的 OpenTUI 原生包。
- **CLI release 抢走 “latest”**：`gh release create` 默认把新 release 设为 latest。
  发布 CLI/桌面端时加 `--latest=false`，或在 GitHub 上手动把扩展 release 改回 latest。

## 8. 来源与许可

- 上游：<https://github.com/cline/cline>
- 基线：`v4.1.28`（`cbc7d14`）
- License：MIT，见 [LICENSE](LICENSE)

## 9. 已发布的 Release

| Tag | 产物 | SHA-256 |
| --- | --- | --- |
| [cline-vscode-4.1.28-20261212](https://github.com/wangma/cline/releases/tag/cline-vscode-4.1.28-20261212) | `cline-vscode-4.1.28-20261212.vsix`（14,277,372 字节） | `45eeb64d3614ba2f70526ee13d35633d0d5b99cb2c6cd0cd43c71ce1d57c933c` |
| [cline-cli-windows-x64-20261212](https://github.com/wangma/cline/releases/tag/cline-cli-windows-x64-20261212) | `cline-cli-windows-x64-3.0.76.exe`（145,853,440 字节）+ `.exe.sha256` + `RELEASE-NOTES.md` | `16e8cd100a8981ec5442bd830289c46bd58775dfd90c09611e7f21c5e3bb10c0` |

扩展 Release 由 GitHub Actions 在 tag 推送后自动构建（源码提交 `fb4a4e3`），
资产包含 `.vsix` 与 `.vsix.sha256`，下载后可用
`sha256sum -c cline-vscode-4.1.28-20261212.vsix.sha256` 校验。

CLI Release 由 Windows x64 机器用 `bun -F @cline/cli build:platforms:single`
手动构建并发布（源码提交 `1b3115f`，tag 是附注 tag，指向 `internal-build` 的
`1b3115f`）。GitHub 上该 release 记录的 `target_commitish` 是 `main`，那只是发布页
元数据；重建 tag 时务必显式使用 `internal-build`。校验：

```bash
sha256sum -c cline-cli-windows-x64-3.0.76.exe.sha256
```

> 2026-12-12 之后 `releases/latest` 指向 CLI release（创建时间更晚）。
> 发布 CLI/桌面端时加 `--latest=false`，让扩展保持 “latest”。

## 10. 三端状态（2026-12-12）

| 端 | 版本 | 产物 | 发布状态 |
| --- | --- | --- | --- |
| VS Code 扩展 | `4.1.28` | `.vsix` | 已发布（Actions 自动构建，源码 `fb4a4e3`） |
| CLI | `3.0.76` | `cline-cli-windows-x64-3.0.76.exe` | 已发布（Windows 手动构建，源码 `1b3115f`）；Linux/macOS 未出产物 |
| 桌面端 | `0.0.51-internal.<date>.<commit>` | `deb` / `dmg` / `nsis`（internal 通道） | 可构建，尚未发布 release |

三端都从同一条 `internal-build` 发布线构建。扩展 release 的 `fb4a4e3` 与 CLI
release 的 `1b3115f` 之间只有 `FORK.md` 文档差异
（`git diff --stat fb4a4e3 1b3115f -- ':!*.md'` 为空），代码完全一致。
