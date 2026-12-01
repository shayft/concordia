# Concordia

Concordia 是一个 AI 团队协作工作区。用一段话描述需求，AI 会设计团队、拆分任务并安排先后顺序；你确认方案后点一次「开始执行」，任务就会自动派发、交付和验收。成员可以用任何 API（Anthropic、OpenAI、Gemini 或兼容网关）或已登录的 Claude Code / Codex CLI。可以在自己的电脑上运行，也可以用 Docker 部署到服务器，通过浏览器远程使用。

## 部署到服务器（Docker）

镜像发布在 `ghcr.io/shayft/concordia`，支持 amd64 和 arm64，内置 Claude Code 与 Codex CLI。一条命令即可启动：

```sh
docker run -d --name concordia --restart unless-stopped -p 8080:8080 \
  -e CONCORDIA_PASSWORD='至少 8 个字符' \
  -v concordia-data:/data -v concordia-home:/home/node \
  ghcr.io/shayft/concordia:latest
```

也可以用 Compose（便于之后修改配置和升级）：

```sh
mkdir concordia && cd concordia
curl -fsSLO https://raw.githubusercontent.com/shayft/concordia/main/compose.yaml
curl -fsSL -o .env https://raw.githubusercontent.com/shayft/concordia/main/.env.example
# 编辑 .env，至少填写 CONCORDIA_PASSWORD
docker compose up -d
```

浏览器打开 `http://服务器地址:8080`，输入访问密码登录。数据、网页里保存的 API Key 和 CLI 登录分别存放在 `concordia-data` 与 `concordia-home` 两个卷里，升级（`docker compose pull && docker compose up -d`）不会丢失。公网访问请在前面加 HTTPS 反向代理，并设置 `CONCORDIA_PUBLIC_URL`。[部署说明](docs/deploy.md)

不用 Docker 时，在服务器上准备 Node.js 24 和 pnpm 11.25.0，然后：

```sh
pnpm install --frozen-lockfile && pnpm build
CONCORDIA_PASSWORD='至少 8 个字符' CONCORDIA_PORT=8080 pnpm serve
```

设置了 `CONCORDIA_PASSWORD` 就进入服务器模式：监听 `0.0.0.0`，用密码登录，登录状态保留 30 天，重启服务也不会掉线。

## 在本机运行

准备 Git、Node.js 24 LTS（24.16 或更新的 24.x）和 pnpm 11.25.0，在仓库根目录执行：

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm serve
```

不设置密码时只监听 `127.0.0.1` 的随机端口。在启动服务的终端复制本次完整链接，在同机浏览器打开；链接里的一次性令牌用来建立会话。更换浏览器或清除站点数据后，需要重新运行 `pnpm serve` 获取新链接。

## 三步用起来

1. **添加连接**：在 **连接与成员** 点 **添加连接**，选择协议，填写 API 地址、API Key 和模型 ID（多个用逗号分隔）。可以添加任意多个连接。Key 用 AES-256-GCM 加密保存在服务器的数据目录，页面只显示末四位。也可以添加已登录的 Claude Code 或 Codex CLI。
2. **描述需求**：打开 **新需求**，写下目标、背景和希望得到的成果，选择用哪个模型做规划，点 **生成方案**。AI 会给出团队成员（职责、提示词、所用模型）、任务及依赖关系和验收标准。不满意可以改写需求后重新生成。
3. **开始执行**：确认方案后点 **开始执行**。系统会创建成员、应用计划，并自动派发就绪的任务；每项交付完成后自动验收，下游任务随即开始。调用总数不超过方案显示的上限，你也可以在 **调用预算** 里另设上限，或在任务板随时 **全局停止**。全部完成后，任务板顶部的 **交付成果** 会列出最终交付物。

想逐项控制的话，**计划与审批** 仍然保留手工编写 spec、成员会议、并行比较、负责人生成和逐次批准调用等高级用法。

## 高级：手工配置连接与团队

选择连接前，先核对本机系统与 CLI 版本、账户和组织策略，以及真实验证的范围。[连接兼容矩阵](docs/compatibility.md) · [机主统一验收](docs/verification/README.md#个人设备统一验收)

在 **连接与成员** 中按下列顺序配置。工作区之间共享连接目录；每份工作流各自保存任务、投递记录和交付版本。

1. 如同一订阅或网关账号有多个连接，可先新建 **额度池** 并设置并发上限。
2. **添加连接**。CLI 可选 Claude Code 或 Codex，保留自动探测或填写可执行文件绝对路径。API 可选 Chat Completions、Responses、Gemini Native 或 Anthropic Messages，填写网关实际 API 根路径。需鉴权时直接在表单的 API Key 里填写（加密保存在服务器）；也可以在高级参数里改用 `keychain:名称`（系统钥匙串）或 `env:变量名`（服务进程的环境变量）。高级字段支持端点、请求头引用、超时、输出上限和采样参数。[凭据操作](docs/credentials.md) · [协议适配](docs/providers.md)
3. 在 **模型** 下绑定连接，填写真实的供应方模型 ID；用 API 的原生工具或受限 JSON 文本动作模式。然后在 **岗位** 下设置职责、系统提示词、连接和模型。CLI 岗位可沿用原生默认模型。编辑或禁用单个条目只作用于所选条目；正在使用的绑定可能需要先结束当前执行。
   在岗位编辑框可选择直属上级。勾选“逐项限制岗位动作”后可选择仅允许的动作，空清单会禁止该成员发出模型动作；未选择自定义时使用运行时默认权限。
4. 从连接或岗位点 **验证**。CLI 先预检，核对实际路径、版本、登录、计费和权限，再批准真实调用。CLI 的登录由用户在原生工具中完成。API 连接若还没有模型，可以在验证框点 **为此连接添加模型**，保存后返回同一个验证框，再单独批准一次测试。失败时显示诊断，由用户处理当前连接。
5. 在新工作区的 **计划与审批** 使用会议、并行比较、成员审查、负责人生成或手工 spec。真实成员的 `id` 对应岗位标识，`connection` 对应该岗位绑定的连接标识。模板会带入所选岗位；修改手工草案后需重新预览并批准。负责人生成计划会发生一次真实调用。先勾选允许发给负责人的岗位，再核对目标、模型及待发送的岗位字段并批准。离开页面后，可回到同一工作区的 **规划请求** 查看进度、单独取消或载入已生成的草案。载入后仍需预览并批准才会应用。
6. 在就绪任务上选择单项授权或从看板授权批量派发。单个 API 执行按请求上限授权；CLI 按程序启动计次，内部可能有多轮模型调用，计费来源不明时按“未知”处理。需要写代码时先在 **代码与联调** 注册独立测试仓库、目标分支和项目命令，在明确开启写入后为对应任务创建 worktree，再在任务执行授权里选择它。项目命令使用可执行文件绝对路径和参数数组。联调时勾选提交版本，查看测试与差异，再决定是否合并。

**工作区草稿** 会在输入和生成后自动保存。看到“草稿已与当前工作区同步”后，可切去核对岗位，也可关闭网页或重启服务。返回后先校验并预览差异。若另一窗口已修改草稿，先复制需要保留的文字，再载入服务端版本。

**代码与联调** 中，每个成员工作树可分别查看未提交差异和已发布提交相对基线的差异。普通项目的合并审批同时展示计划修订、来源提交和已通过的项目命令。**活动记录** 默认展示最近 100 个事件，可翻到更早的记录。若重启后出现待核对的进程，在处理后点击“重新核对进程”，再决定是否重试任务。

**模型 → 模型价格** 可填写同一币种下每百万输入和输出 token 的单价。**活动记录 → 执行成本** 按执行开始时选定的模型与单价、供应方实际返回的用量估算金额。改价仅影响后续执行。缺少模型、任一方向单价或用量时，金额显示“未知”；实际扣费以供应方账单为准。

**调用预算** 页面可分别为全局、当前工作区、岗位、连接和额度池设置累计调用数、累计输入与输出 token、并发数上限。只填需要限制的字段；移除上限保留累计用量。API 按实际请求计次、CLI 按程序启动计次，未知 token 用量计入估计。**活动记录 → 下载脱敏审计摘要** 会下载当前工作区的 JSON 文件，适合核对任务执行状态和用量。

## 检查已有 CLI

先在相应原生程序中登录，再执行预检。下面的命令只查询现有 CLI，输出路径、版本、认证状态、计费环境变量的名称和来源，以及实际权限参数。

```sh
pnpm verify env
pnpm verify inspect codex
pnpm verify inspect claude
```

找不到程序时给 `inspect` 和后续 `run` 传相同的 `--executable "可执行文件绝对路径"`。Linux/macOS 需要可执行权限。Windows 选择官方原生 `.exe`；如果 PowerShell 找到的只是 npm 的 `.cmd` 启动脚本，请选对应安装目录里的原生程序。默认在新建的空目录执行；需要指定目录时使用 `--cwd "工作目录绝对路径"`。涉及计费的环境变量只有按名称逐项选择后才会传入。见 [CLI 参数及计费说明](docs/cli.md)。

每条 `run` 命令会启动一次可能消耗额度的任务。核对预检结果后，将引号内的预检 ID 占位符替换为本次输出的 `inspectionId`。Claude 的受管 hooks 可覆盖用户权限设置，须先在原生 Claude Code 的 `/status` 中核对 Setting sources。确认没有 Managed settings 后，再按下例预检和运行。

```sh
pnpm verify run codex --inspection "Codex预检ID" --approve-call --record
pnpm verify inspect claude --confirm-unmanaged
pnpm verify run claude --confirm-unmanaged --inspection "Claude预检ID" --approve-call --record
```

成功后只保留固定回显及必要的协议字段。同一 CLI 版本的回放保存在 `packages/runtimes/fixtures/recorded` 下，运行 `pnpm test` 会自动重放。预检或运行失败可查诊断；实际账单需在供应商用量页核对。

## 验证一个网关

先在自己的终端录入密钥，按隐藏提示输入。Linux 需要当前桌面会话有已解锁的 Secret Service，macOS 和 Windows 分别使用当前用户的钥匙串和凭据管理器。[凭据操作说明](docs/credentials.md)

```sh
pnpm credential:set keychain:my_openai_gateway
```

将以下地址和模型名替换为实际配置，确认花费后运行。程序向该 API 根路径下的 `chat/completions` 发一次 POST，报告 HTTP 状态、耗时、返回文本和可用的用量。阶段 1 的探针要求只回复固定短句 `CONCORDIA_OK`。详见[网关验证](docs/gateway.md)。

```sh
pnpm verify run gateway --base-url "https://gateway.example.com/v1" --model "自定义模型ID" --credential keychain:my_openai_gateway --approve-call
```

## 验证分工与交付耗时

负责人可以在执行中提议新增或改派任务。在任务板的「分工提议」中预览任务、负责人和调用上限，然后批准或拒绝。当前有任务运行时，提议保留到运行结束。若其他窗口修改了计划或目标任务，请刷新差异后再决定。

运行 `pnpm benchmark:load` 可在本机临时库中重建 100 张卡和两种规模的执行历史，测量经会话验证的 HTTP 请求延迟与 SQLite WAL 大小。[测量方法和结果](docs/verification/proposals-and-load.md)

## 验证与人工验收

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

Vitest 回归使用临时数据、假 CLI 与回环模拟服务。Windows 的进程测试使用系统 .NET Framework 4.x 的 C# 编译器生成临时测试程序。按阶段核对每项已经运行的命令、真实平台和待验证项；CI 的系统矩阵只计入该系统上实际执行的测试。[验收记录目录](docs/verification/) · [阶段 1 连接验收](docs/verification/stage-1.md)

人工验收请使用自己的测试仓库和独立工作区。分别验证真实桌面启动下的 CLI 路径与登录、授权后的两个 CLI 与自定义网关、平台凭据库、取消及重启恢复，最后由真实成员完成“计划 → 分派 → 阶段交付 → 联调测试 → diff 审查 → 合并”并核对账单。在本机记录系统、CLI 版本及参数、模型、状态和经净化的回显，凭据始终留在系统凭据库。未配备账号或目标系统的项目保留“尚未验证”。

## 数据、停止与升级

| 平台 | 默认应用数据目录 |
| --- | --- |
| Linux | `$XDG_DATA_HOME/concordia`，未设置时为 `~/.local/share/concordia` |
| macOS | `~/Library/Application Support/Concordia` |
| Windows | `%LOCALAPPDATA%\Concordia` |

首次启动会创建目录及 SQLite 数据库并执行迁移。可在启动前设置 `CONCORDIA_DATA_DIR` 为当前用户专用的本地绝对路径。停止前先等待执行结束或从看板取消，再在服务终端按 Ctrl+C 并等待退出。重启后在任务板和活动记录核对中断项与进程恢复结果，选择是否重试。

已有安装若提示目录库、工作树登记库或演练历史库缺失或无效，请保留数据目录和 SQLite 旁文件，从同一完整备份恢复到新目录，核对预算上限和发布提交。数据目录中的 `secret.key` 用于解密网页保存的 API Key，备份时会一并复制。[缺库恢复验收](docs/verification/ledger-recovery.md)

升级前先停服，另行保存用户项目的 Git 对象及需要保留的分支，用备份工具创建应用数据快照。备份目标须为尚不存在的目录，父目录须已存在。恢复演练使用新的目标目录。命令中的路径请换成本机绝对路径。

```sh
pnpm exec tsx apps/server/src/backup.ts create "/absolute/concordia-data" "/absolute/backups/concordia-01"
pnpm exec tsx apps/server/src/backup.ts restore "/absolute/backups/concordia-01" "/absolute/restored"
```

换到已选定的新发行版本后，重新运行锁文件安装、构建和启动命令，打开原工作区核对任务与版本。系统凭据、CLI 会话及外部 Git 仓库需要分别保管；工作树恢复还依赖原仓库与位置登记。[备份和恢复说明](docs/operations.md)

卸载前先审查未提交的工作，再通过 **代码与联调** 逐一清理平台创建的工作树，确认需要保留的分支，停止服务。核对路径后可移除 Concordia 的应用副本和专用数据目录。网关凭据按服务名 `Concordia` 在系统凭据界面逐项处理。保留原始项目及原生 CLI 的配置和认证。[完整卸载流程](docs/operations.md)

[项目方案](Multi_Agent_Platform_Proposal.md) · [开发计划](DEVELOPMENT_PLAN.md) · [工程决策](docs/decisions.md)

## 发布、许可与反馈

源码按 MIT 许可发布，允许商用、修改和再分发，分发时须保留版权与许可声明。候选包提供提交标识、依赖锁、SHA-256 和 CycloneDX 依赖清单；三系统从同一份归档安装并演练回退。[MIT 许可](LICENSE) · [下载与核验源码候选](docs/release-artifacts.md)

在 **活动记录** 可以检查模型调用批准、历史预算和对应的执行。个人账户的计费、企业受管设备策略和真实三成员交付各自有验收入口。[私有审计记录](docs/governance.md) · [个人设备验收](docs/verification/README.md) · [报告问题与安全联系方式](SECURITY.md)

[本版变更记录](CHANGELOG.md) · [候选验收结果与独立试用清单](docs/verification/rc-acceptance.md)
