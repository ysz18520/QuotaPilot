# AI Quota-Aware Task Scheduler（额度感知型 AI 任务调度器）可行性调研

## 1. 结论：完全可行，且与 Magpie 可无缝衔接

基于本机环境的实测结果，这个工具**不仅完全可以实现，而且非常顺滑**——因为你已经安装的 **Magpie** 和 **Codex CLI** 恰好提供了实现“额度感知 + 断点续跑”所需的全部底层能力：

1. **Magpie 官方已内置结构化额度查询与阻塞等待接口**：
   - 命令行：`magpie quota --json`（默认路径：`%LOCALAPPDATA%\Programs\magpie\magpie.com`）
   - 本地网关 HTTP API：`GET /v1/magpie/quotas`
   - 官方等待原语：`magpie quota wait codex`（自动监测所有已启用 Codex 账号，任一账号额度恢复时立刻返回 `exit 0`）
   - 每个账号返回的 JSON 都包含精确到秒的字段：
     - `plan`（`free` / `plus` / `team`）
     - `windows[].used`、`windows[].remaining`
     - `windows[].resetsAt`（例如 `2026-12-27T02:44:29+08:00`）
     - `pin`（账号唯一标识，可用于区分或过滤 Free/付费账号）
2. **Codex CLI (`codex-cli 0.175.0`) 原生支持非交互执行与断点续跑**：
   - 非交互执行：`codex exec -C <工作目录> --json <任务提示词>`
   - **会话续跑**：`codex exec resume <session_id> "继续未完成的任务"`
   - 这意味着即使某个长任务跑到一半把所有账号额度耗尽，也不会白跑——调度器记录 `session_id`，等 Magpie 提示最早的账号恢复后，直接 `resume` 无缝接续上下文。
   - 且 Codex CLI 与本机 Codex 桌面端共享 `~/.codex` 会话存储，跑完或中途都可以在桌面客户端查看记录。

---

## 2. 核心痛点与架构设计

传统定时任务（Cron）的问题是：**只认时间，不认额度**。到点触发时如果遇到 `429 / usage limit reached`，任务直接失败或空转。

我们的工具应该是一个 **「额度驱动（Quota-Driven）的任务队列与状态机」**，而不是死板的闹钟：

```
任务队列 (SQLite / JSON)
  ├── 待执行 (pending)      — 支持优先级、指定工作目录、前置依赖、定时不早于(not_before)
  ├── 运行中 (running)      — 绑定执行器(Codex/Gemini) + session_id + 实时日志流
  ├── 等待额度 (waiting_quota) — 记录触发原因与预计恢复时间 (next_reset_at)
  ├── 已完成 (completed)    — 保存最终输出、耗时、改动摘要
  └── 失败/需人工 (failed)  — 区分「额度耗尽(可自动恢复)」与「真实报错(需人工确认)」
```

### 核心调度闭环（Codex 为例）

1. **启动前预检（Pre-flight Check）**：
   - 调用 `magpie quota --json`（或网关 API）读取所有 Codex 账号状态。
   - 过滤掉不想消耗的账号（例如忽略 `plan == "free"`，只盯 `team` / `plus` 账号，或只看 Magpie 里已勾选启用的账号）。
   - 如果存在 `5 hours` 与 `7 days` 窗口均未满的账号 → 立即派发队列中的下一个任务。
   - 如果全部耗尽 → 计算 `min(resetsAt)`，将调度器置为 `waiting_quota` 状态并显示倒计时（或调用 `magpie quota wait codex`），到点自动唤醒。
2. **执行期监控（Stream & Detect）**：
   - 通过 `codex exec --json` 实时读取 JSONL 事件流，提取 `thread_id / session_id`。
   - 若执行期间某个账号耗尽，Magpie 会先尝试自动切换到下一个可用账号。
   - 若所有账号均耗尽并触发 429 / 限流错误 → 调度器捕获该信号，将任务状态标记为 `waiting_quota`（保留 `session_id`），而不是标记失败。
3. **恢复后无缝续跑（Auto-Resume）**：
   - 当 Magpie 检测到最早的账号窗口重置（如 `02:44`、`02:59`、`03:20`）后，调度器自动触发：
     `codex exec resume <session_id> "额度已恢复，请继续完成上面的任务"`。
   - 一个任务彻底完成后，若当前仍有余量，自动顺延执行队列里的下一个预定任务。

---

## 3. Gemini 侧的接入方案分析

本机环境检查发现：
- 目前已安装 **Codex CLI** + **Codex 桌面端** + **Magpie** + **Antigravity**。
- 尚未安装独立的 `gemini` CLI（`@google/gemini-cli`）。

根据你平时实际使用的“Gemini 客户端”，可以对应采用不同适配层（Executor Plugin 架构，统一接口，随时扩展）：

| 方案 | 对应形态 | 自动化程度 | 额度感知方式 |
| :--- | :--- | :--- | :--- |
| **A. Gemini CLI (`@google/gemini-cli`)**（最推荐） | 官方终端 Agent，支持 `gemini -p "..." --output-format stream-json --resume` | 极高，与 Codex CLI 对称，支持本地读写代码和会话续跑 | 捕获 429 / ResourceExhausted + 退避重试，或接入 Magpie/自定义配额追踪 |
| **B. Gemini API / Magpie 网关直连** | 通过 HTTP API 调用 Gemini 模型 | 极高，适合纯文本分析、总结、批量生成任务 | 读取响应头 `Retry-After` / 429 错误 + 账号池轮换 |
| **C. Antigravity 本地会话接口** | 你当前正在使用的 Antigravity 客户端 | 中高，可通过本地会话管理接口触发任务 | 按会话状态与报错检测处理 |
| **D. 网页/桌面端 GUI 自动化** | 模拟点击窗口输入 | 较低（易受界面更新/锁屏影响），不推荐作为主力 | 只能靠界面文本识别 |

---

## 4. 建议的技术栈与产品形态

既然你希望做成一款日常好用的本地工具/软件，推荐采用 **轻量后台守护进程 + 本地 Web UI（或桌面端）**：

- **后端调度引擎**：Node.js (TypeScript) 或 Python（本机两者均已安装：Node.js + Python 3.15）
  - 负责任务队列持久化（SQLite）
  - 定时/事件驱动轮询 Magpie 额度
  - 管理子进程（`codex exec` / `gemini`）与日志流
  - Windows 通知 / 飞书 / 邮件 / 声音提醒（任务完成或异常时通知你）
- **前端控制台**：本地 Web 页面（如 `http://127.0.0.1:xxxx`）或轻量桌面壳（Electron / Tauri）
  - **账号额度仪表盘**：直接映射 Magpie 的各账号 5h/7d 进度条与精确恢复倒计时（`02:44`、`02:59`、`03:20`）
  - **任务编排队列**：添加预定任务（选择 Codex/Gemini、工作目录、模型、沙箱权限、执行顺序、重试策略）
  - **实时终端日志**：查看正在跑的任务输出和历史回放
  - **一键暂停 / 插队 / 手动续跑**

---

## 5. 开发前需要确认的关键问题

1. **Gemini 客户端具体指哪一个？**（`@google/gemini-cli`、Antigravity，还是网页/桌面版 Gemini？）
2. **账号过滤规则**：截图里有一个 `ChatGPT Free` 账号显示 `已用 0%`，平时是否希望调度器**忽略 Free 账号**，只把 Plus / Team 账号计入可用额度？
3. **软件形态偏好**：优先做「本地 Web 管理界面 + 后台常驻服务」（开发快、稳定、随时浏览器打开），还是打包成「独立 Windows 桌面应用（托盘常驻）」？
4. **任务执行权限**：Codex 自动无人值守跑任务时，默认用 `--approve-for-me`（安全工作区写入）还是按任务单独配置权限？
