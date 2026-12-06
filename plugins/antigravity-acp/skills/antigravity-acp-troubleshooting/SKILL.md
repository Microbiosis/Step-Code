---
name: antigravity-acp-troubleshooting
description: 使用 Antigravity ACP 插件时排查非交互权限拒绝、认证失败、进程取消、输出截断和协议异常，并选择正确的 step acp 运行方式。
---

# Antigravity ACP 插件使用与故障排查

本 Skill 供 StepCode 宿主编排和诊断 Antigravity ACP 插件使用，适用于任何任务，不限于代码复审。它由 StepCode 加载，不会自动注入到 Antigravity 外部 Agent。

## 基本使用

确认插件已发现：

```bash
step acp --list-agents
```

输出应包含 `antigravity-acp:antigravity`。运行任务：

```bash
step acp --agent antigravity-acp:antigravity --cwd <workspace> "<prompt>"
```

常用选项：

- `--cwd <path>`：工作目录和项目插件发现根。
- `--workspace <path>`：额外允许的工作区，可重复。
- `--approval confirm|allow|deny`：权限策略，默认 `confirm`。
- `--mode text|json`：输出模式，默认 `text`。

## 非交互权限拒绝

`step acp` 默认使用 `--approval confirm`。在无 TTY 的工具调用、子进程或自动化环境中，宿主会失败关闭，把权限请求按拒绝处理。

典型症状：

- Agent 已读取部分文件，但执行 `git log`、`git diff` 或其他命令后停止。
- 日志出现 `Tool confirmation ... approved=false`。
- 随后出现 `CancelCascadeInvocation`。
- transcript 出现 `user denied permission to run command`。

处理方式：

- 在真实交互终端运行 `step acp`，出现权限提示时手动允许。
- 只有在用户明确批准且工作区可信时，才使用 `--approval allow`。
- `--approval allow` 会自动批准所有权限请求，不应在不可信仓库中默认使用。
- 不要用其他命令或脚本绕过权限拒绝。

## 认证问题

如果出现 `Authentication required`：

```bash
agy acp --login
```

登录完成后重试。Antigravity 会使用缓存凭据；不要把 API Key 或 Token 写进插件清单。

## 输出截断与任务未完成

工具展示可能只返回前约 50,000 字符。将完整输出保存到文件：

```bash
step acp \
  --agent antigravity-acp:antigravity \
  --cwd <workspace> \
  --approval <confirm|allow> \
  "<prompt>" > <output.txt> 2> <stderr.txt>
```

判断任务是否完成时，不要只看工具返回的开头。检查：

- 保存文件是否完整。
- Agent 是否返回最终结果，而不是只有工具调用日志。
- 进程是否被取消或权限拒绝。
- JSON 模式是否有最终 `stop` 事件。

## 日志诊断

Antigravity ACP 日志通常位于：

```text
~/.gemini/antigravity-cli/log/acp-server-*.log
~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/logs/transcript.jsonl
```

优先搜索：

- `approved=false`
- `CancelCascadeInvocation`
- `Authentication required`
- `permission check failed`
- `status":"ERROR"`
- `MCP server connection closed unexpectedly`

## 安全边界

- 工作区回调限制不是操作系统级沙箱。
- 外部 Agent 仍以用户权限运行。
- 不在插件清单或提示中放置秘密。
- 优先使用 Antigravity 缓存登录态。
- 对不可信工作区保持 `confirm` 或 `deny`，不要为了跑通任务盲目使用 `allow`。
