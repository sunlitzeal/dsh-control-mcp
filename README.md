# dsh-control-mcp

参考 `dsh-baton` 的双端桥接架构，为 **DeepSeek Harness (`dsh`) Desktop** 定制的零外部依赖控制插件与 MCP Server：

- **Host 端插件** (`host/` -> `dsh-control-host`)：运行在 DeepSeek Harness Desktop 宿主进程内（Cordis 插件），直接挂接 `sessionController` 与 `workspaceRegistry`，通过本地 IPC（Windows 命名管道 `\\.\pipe\dsh-control-<hash>`，macOS/Linux 为 `~/.dsh-control/host.sock`）提供控制能力。
- **MCP 端服务** (`src/` -> `dsh-control-mcp`)：基于标准输入输出（stdio）的 JSON-RPC 2.0 MCP Server，暴露 `dsh_ctrl_*` 工具给 Antigravity 或其他 MCP 客户端。

## 暴露的 MCP 工具

| 工具名 | 说明 |
|---|---|
| `dsh_ctrl_ping` | 检测与 DeepSeek Harness 插件的连通性、版本、PID 与管道地址 |
| `dsh_ctrl_workspaces` | 列出已注册的工作区 |
| `dsh_ctrl_create_workspace` | 注册或创建工作区 |
| `dsh_ctrl_list_sessions` | 列出活跃或最近的非归档会话 |
| `dsh_ctrl_read_session` | 读取指定会话的最近对话消息 |
| `dsh_ctrl_models` | 查看当前 DSH 可用的 Provider、模型及推理档位 |
| `dsh_ctrl_send` | 向已有会话发送提示词或基于 `cwd` 新建会话（支持 `wait_s` 一步等待完成） |
| `dsh_ctrl_wait` | 等待运行中的任务结束、失败或进入人工提问状态 |
| `dsh_ctrl_status` | 查看某次运行（`run_id`）或会话（`session_id`）的状态 |
| `dsh_ctrl_cancel` | 中止指定运行或停止会话当前活动 |
| `dsh_ctrl_answer` | 回答 DeepSeek Harness 触发的交互式提问 |
| `dsh_ctrl_rename_session` | 重命名会话标题 |
| `dsh_ctrl_list_runs` | 查看最近记录的控制任务 |

## 安装与启用步骤

### 1. 构建 Host 插件压缩包

```powershell
& "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" src/pack-host.mjs
```

生成文件：`dist/dsh-control-host-0.1.0.tgz`。

### 2. 安装插件到 DeepSeek Harness Desktop

1. 打开 **DeepSeek Harness Desktop**。
2. 进入 **插件（Plugins）** 页面，选择本地安装 / 从 `.tgz` 安装，选中 `dist/dsh-control-host-0.1.0.tgz`。
3. 启用 `dsh-control-host` 插件。

> 可通过 Harness Web 路由 `GET /dsh-control/status` 查看插件状态；开启自动授权需在 Harness 进程环境变量中设置 `DSH_CONTROL_AUTO_APPROVE=allow`（默认保持在 Harness UI 中弹窗确认）。

### 3. 注册 MCP Server 到 Antigravity

```powershell
& "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" src/setup.mjs --antigravity
```

该命令会在 `~/.gemini/config/mcp_config.json` 中写入 `"dsh-control"` 配置，之后**重启一次 Antigravity** 即可在对话中直接调用 `dsh_ctrl_*` 工具。

### 4. 运行状态检查与自动化测试

```powershell
& "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" src/setup.mjs --status
& "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" --test --test-concurrency=1 tests/*.test.mjs
```

## 扩展自定义能力

1. 在 `host/lib/index.js` 的 `methods` 对象中新增 RPC 方法（可直接调用 `ctx.sessionController`、`ctx.workspaceRegistry` 或其他 Cordis 服务）。
2. 在 `src/mcp.mjs` 的 `TOOLS` 数组中添加对应的 MCP 工具定义与 `hostCall` 转发。
3. 重新运行 `src/pack-host.mjs` 并在 Harness 插件页更新，随后重启 Antigravity。
