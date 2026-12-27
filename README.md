# NeuMate Proxy

把 **NeuMate（百度千帆 DuMate 企业版）** 的模型额度反向代理为标准 **OpenAI API** 与 **Anthropic Messages API**，支持 **免开客户端直连**、**多账号轮询账号池**、**实时真实资源点监控**、**NewAPI / Sub2API 风格多令牌管理**，以及 **零依赖 WebUI 管理台 + Windows 原生系统托盘**。

## 核心特性

- **双协议兼容**：
  - OpenAI 协议：`GET /v1/models`、`POST /v1/chat/completions`（流式 SSE、工具调用、视觉多模态、`reasoning_content` 思考过程透传、自动兼容 `role: "developer"`）
  - Anthropic 协议：`POST /v1/messages`（支持 Claude Code 流式 SSE、`thinking`、`tool_use / tool_result`、自定义 Opus/Sonnet/Haiku 模型路由映射）
- **免客户端直连 + 多账号轮询账号池**：
  - 自动解密同步本机 NeuMate 已登录账号，或手动粘贴 `dumate_enterprise_sessionid` / Cookie 导入多个账号
  - 独立自动刷新 `user_token`，同步入池后无需保持 NeuMate 客户端常驻
  - 支持 **轮询 (Round-Robin)**、**加权轮询 (Weighted)**、**剩余额度优先 (Highest Credits)**、**最少调用优先 (Least Used)** 4 种调度策略
  - 遇到 `429 / 401 / 5xx` 自动熔断冷却并在同一请求内无感故障转移；支持低额度阈值自动跳过保护
- **实时资源点监控**：
  - 每分钟定时查询各账号真实可用资源点、累计已用点数、今日/本月消耗点数与调用次数，仪表盘实时汇总全池剩余额度
- **NewAPI / Sub2API 风格 API 令牌管理**：
  - 支持创建/编辑多个自定义 API Key，支持严格鉴权开关、单 Key Token 额度上限、过期时间、允许访问的模型白名单、一键吊销与独立用量统计
- **解锁隐藏可用模型**：
  - 除 UI 内置 5 个模型（`qwen4-max`、`glm-54`、`kimi-k3.2-flash`、`minimax-m4`、`ernie-v55-flash-preview`）外，已内置实测可用的隐藏模型（`deepseek-v4-pro`、`deepseek-v41-flash`、`kimi-k31`、`glm-53`、`qwen3.8-max`、`doubao-seed-2-0-pro` 等）
- **零外部依赖 + 原生 Windows 托盘**：
  - 后端纯 Node.js（>= 18）零 npm 依赖，前端单文件离线即开
  - 双击 `NeuMateProxy.exe` 无黑框静默启动并自动打开 WebUI，常驻右下角系统托盘（支持单实例防重、一键复制端点、重启服务、开机自启）

## 快速开始

### 环境要求
- Windows 10 / 11
- [Node.js](https://nodejs.org/) >= 18

### 启动方式
1. 直接双击 **`NeuMateProxy.exe`**（或 `start.bat`），会自动在后台启动网关、常驻右下角系统托盘并打开浏览器访问 `http://127.0.0.1:18765`。
2. 也可以在终端直接运行：
   ```bash
   node server.js
   ```
3. 首次启动会自动尝试从本机 NeuMate 客户端同步已登录账号；之后也可以在 WebUI 的 **「账号池与额度」** 页面通过本机同步或粘贴 Cookie 添加更多账号。

## 常见客户端接入

- **OpenAI 兼容客户端**（Cherry Studio / Chatbox / Cline / Roo Code / Cursor / Open WebUI / OpenCode）
  - Base URL：`http://127.0.0.1:18765/v1`
  - API Key：在 WebUI「API 令牌」页创建并复制
- **Claude Code（Anthropic 协议）**
  ```powershell
  $env:ANTHROPIC_BASE_URL = "http://127.0.0.1:18765"
  $env:ANTHROPIC_API_KEY = "你的令牌"
  claude
  ```

## 项目结构

```text
├── server.js           # HTTP 代理网关 + WebUI Admin API
├── accounts.js         # 多账号轮询池、Token 自动续期、实时资源点监控
├── keys.js             # 多 API 令牌管理、额度/模型白名单/过期校验
├── anthropic.js        # Anthropic Messages API <-> OpenAI 协议转换
├── discovery.js        # 本机 NeuMate 上游发现与模型目录
├── config.js           # 持久化配置与统计读写
├── public/index.html   # 零依赖 WebUI 管理台
├── tray/
│   ├── NeuMateTray.cs  # Windows 原生系统托盘源码 (C#)
│   └── app.ico         # 应用与托盘图标
├── NeuMateProxy.exe    # 编译好的 Windows 托盘启动器
└── start.bat           # 快捷启动脚本
```

## 重新编译托盘程序（可选）

使用 Windows 自带 .NET Framework 编译器即可编译，无需安装 Visual Studio：

```powershell
C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe `
  /nologo /target:winexe /optimize+ /utf8output `
  /win32icon:tray\app.ico /out:NeuMateProxy.exe `
  /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.dll `
  tray\NeuMateTray.cs
```

## 隐私与安全说明

- 本地运行生成的 `accounts.json`（含账号 Cookie/Token）、`keys.json`、`config.json`、`stats.json`、`proxy.log` 均已加入 `.gitignore`，切勿公开分享或提交到代码仓库。
- 本项目仅供个人学习与本地复用已授权账号额度，请遵守所属机构与平台的使用规范。
