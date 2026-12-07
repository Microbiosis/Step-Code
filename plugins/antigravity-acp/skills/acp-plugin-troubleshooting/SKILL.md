---
name: acp-plugin-troubleshooting
description: 排查 StepCode ACP 插件在任意任务中的权限拒绝、认证失败、进程取消、输出截断和协议错误；适用于 Antigravity、MiniMax 等外部 ACP Agent。
---

# ACP 插件通用使用与故障排查

本 Skill 适用于所有通过 `step acp` 启动的外部 ACP 插件，不绑定具体工具、任务或 Agent。它由 StepCode 加载，不会自动注入外部 Agent。

## 30 秒判断

先确认 Agent 是否返回最终结果。如果没有，按最后一条错误分类：

| 最后现象 | 含义 | 处理 |
|---|---|---|
| `permission check failed`、`approved=false`、`user denied permission`、`CancelCascadeInvocation` | 权限请求被拒绝，会话取消 | 子进程调用用 `--approval delegate` 交给调用方决定；交互终端手动允许；可信任务可用 `--approval allow` |
| `Authentication required` | 外部 Agent 未登录或凭据失效 | 执行对应 Agent 的登录命令 |
| 进程退出、连接关闭、JSON-RPC 错误 | 命令、环境或协议问题 | 检查 stderr、命令路径和 Agent 日志 |
| 只显示开头、没有最终回复，但进程正常结束 | 可能只是展示截断 | 将完整输出保存到文件后检查 |

不要只根据工具名判断。`git`、shell、文件写入、MCP 工具、网络请求等，只要触发权限请求，都可能停止。

## 基本命令

确认插件已发现：

```bash
step acp --list-agents
```

运行任务：

```bash
step acp --agent <plugin-id>:<agent-id> --cwd <workspace> "<prompt>"
```

常用选项：

- `--cwd <path>`：工作目录和项目插件发现根。
- `--workspace <path>`：额外允许的工作区，可重复。
- `--approval confirm|allow|deny|delegate`：权限策略，默认 `confirm`。
- `--permission-dir <dir>`、`--permission-timeout <秒>`：委托审批的目录和超时。
- `--mode text|json`：输出模式，默认 `text`。

## 权限拒绝：任何工具都可能触发

`step acp` 默认使用 `--approval confirm`。在无 TTY 的工具调用、子进程或自动化环境中，宿主会失败关闭，把权限请求按拒绝处理。

常见触发工具包括：

- shell 命令，例如 `git`、`npm`、`pnpm`、测试命令；
- 文件写入或删除；
- MCP 工具调用；
- 网络请求；
- 安装依赖或其他外部操作。

典型症状：

- Agent 已读取部分文件，但执行下一个需要权限的工具后停止。
- 日志出现 `Tool confirmation ... approved=false`。
- 随后出现 `CancelCascadeInvocation`。
- transcript 出现 `user denied permission to run command`。

处理方式：

1. 由另一个 Agent（例如 StepCode 主 Agent）通过子进程调用时，使用委托审批，让调用方逐条决定（见下一节）。
2. 在真实交互终端运行 `step acp`，出现权限提示时手动允许。
3. 只有在用户明确批准且工作区可信时，才使用：
   ```bash
   step acp --agent <plugin-id>:<agent-id> --approval allow "<prompt>"
   ```
   `--approval allow` 会自动批准所有权限请求，不应在不可信仓库中默认使用。
4. 不要用其他命令或脚本绕过权限拒绝。

注意：`--approval` 是 StepCode 宿主参数，不是 `agy` 或其他外部 Agent 的参数。安装内置插件不会改变默认权限策略。

## 委托审批：由主 Agent 处理权限请求

`--approval delegate` 让 StepCode 把每个权限请求（Agent 的工具确认、宿主的文件写入和终端回调）交给启动它的进程决定，而不是因为没有 TTY 直接拒绝。

1. 后台启动会话（主 Agent 用 run_command 的 run_in_background）：
   ```bash
   step acp --agent <plugin-id>:<agent-id> --cwd <workspace> --mode json \
     --approval delegate --permission-dir <dir> --permission-timeout 600 "<prompt>" > <out.jsonl>
   ```
2. 读取输出或轮询待决请求：
   ```bash
   step acp --permission-dir <dir> --list-permissions
   ```
   JSON 模式的输出流里会出现 `permission_request` 事件，包含 `requestId`、`summary`（命令或操作）、`options` 和 `details`。
3. 根据用户授权和工作区可信度做决定：
   ```bash
   step acp --permission-dir <dir> --decide <requestId> allow|allow_always|reject|reject_always|cancel
   ```
4. 输出流中的 `permission_decided` 事件确认结果；最后的 `stop` 事件表示会话结束。

超过 `--permission-timeout` 未决定的请求按拒绝处理，会话不会无限挂起。拿不准的操作应先问用户，不要为了跑通任务一律批准。


## 认证问题

如果出现 `Authentication required`，执行对应 Agent 的登录命令。例如：

```bash
# Antigravity
agy acp --login

# MiniMax Code
mcode login
```

登录完成后重试。不要把 API Key 或 Token 写进插件清单。

## 进程与协议问题

如果 Agent 无法启动或连接中断，检查：

- `step acp --list-agents` 是否能发现目标 Agent。
- 命令是否在绝对 `PATH` 目录中。
- stderr 是否有 `ENOENT`、权限错误或协议错误。
- 工作目录是否存在且可访问。
- Agent 自身日志是否记录崩溃或连接关闭。

## 输出截断与任务未完成

工具展示可能只返回前约 50,000 字符。将完整输出保存到文件：

```bash
step acp \
  --agent <plugin-id>:<agent-id> \
  --cwd <workspace> \
  --approval <confirm|allow|delegate> \
  "<prompt>" > <output.txt> 2> <stderr.txt>
```

判断任务是否完成时，检查：

- 保存文件是否完整。
- Agent 是否返回最终结果，而不是只有工具调用日志。
- 进程是否被取消或权限拒绝。
- JSON 模式是否有最终 `stop` 事件。

## 日志诊断

优先查看 StepCode stderr 和外部 Agent 日志。

Antigravity 日志通常位于：

```text
~/.gemini/antigravity-cli/log/acp-server-*.log
~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/logs/transcript.jsonl
```

其他 Agent 使用各自的日志目录。统一优先搜索：

- `approved=false`
- `CancelCascadeInvocation`
- `Authentication required`
- `permission check failed`
- `status":"ERROR"`
- `connection closed`
- `process exited`

## 安全边界

- 工作区回调限制不是操作系统级沙箱。
- 外部 Agent 仍以用户权限运行。
- 不在插件清单或提示中放置秘密。
- 优先使用 Agent 缓存登录态。
- 对不可信工作区保持 `confirm` 或 `deny`，不要为了跑通任务盲目使用 `allow`。
