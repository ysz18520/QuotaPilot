# QuotaPilot — AI 多账号统筹 & 5H 额度感知排队器（Codex / Antigravity）

QuotaPilot 是一款 Windows 桌面排队工具。下班前把任务排进已有的 Codex 对话，额度恢复后自动续跑。你可以在原窗口查看执行过程，回到 QuotaPilot 查看最新进度和最近结论。

[![下载 Windows x64 便携版 v1.0.3](https://img.shields.io/badge/Windows%20x64-v1.0.3-2563eb)](https://github.com/ysz18520/QuotaPilot/releases/download/v1.0.3/QuotaPilot-1.0.3-x64.exe)
[![Powered by Magpie](https://img.shields.io/badge/前置依赖-Magpie%20路由网关-059669)](#使用前必读前置环境条件)
[![Design Principle](https://img.shields.io/badge/设计铁律-如无必要勿增实体-475569)](./DESIGN_PRINCIPLES.md)

---

## 为什么做 QuotaPilot？（解决的真实痛点）

如果你平时用 **Codex**（搭配多账号 Plus / Team）和 **Antigravity (Gemini)** 做项目开发，一定遇到过这些效率瓶颈：

1. **多账号 + 5 小时滚动限额极难统筹，大量 Token 白白浪费**
   - 早上 10 点开会忘了发第一条消息，直到 12 点才开始用 Codex → 5 小时窗口从 12 点才开始计时，**白白少用 2 小时**，一个工作日根本吃不满两轮 5H。
   - 下班后给 AI 布置了任务，结果凌晨 6 点触发了一个满血账号，窗口被锁到 **11:00 才重置** → 早上 10 点到 11 点正式上班时反而没额度干活！
2. **传统定时任务在 Token 耗尽时毫无意义**
   - 到点触发时一旦遇到 `429 / 额度用尽`，普通定时脚本直接失败；半夜额度恢复时你已经睡着，长任务只能原地干等，没人帮你在原对话框里点「继续」。
3. **账号临近重置，想在无人值守下快速榨干剩余额度**
   - 提前知道明天早 8 点账号额度就会重置，想通宵挂高难度重构/审查/多版本探索任务把剩余 Token 全部用完，但又不能超过 8 点偷吃重置后的新工作额度。

---

## 使用前必读：前置环境条件

> **重要说明：本工具的 Codex 多账号号池感知、自动轮换与单号打点能力基于 [Magpie](https://usemagpie.ai) 构建，使用前必须先安装并配置好 Magpie 环境！**

1. **Magpie（必需 · 用于 Codex 多账号管理）**
   - 请先在本机安装并启动 **Magpie**，在 Magpie 中登录并勾选你的 Codex（ChatGPT Plus / Team 等）账号，完成对 Codex 的接管配置。
   - QuotaPilot 会直接调用 Magpie 的本地 CLI（`magpie quota --json`）与临时网关 Key 自动联动，**不存储、不触碰你的任何账号密码或 Cookie**。
   - *高阶防切号兼容*：如果你习惯在 Codex 保留一个 `ChatGPT Free` 主账号占位（防止额度耗尽切号丢失输入框上下文），QuotaPilot 默认自动忽略 Free 账号，仅统计与调度付费号池，开箱即用。
2. **Codex 桌面端和 CLI**
   - 想在原窗口看到发送的消息和执行过程，请先打开 Windows 版 Codex，选中 QuotaPilot 列表里的已有对话。发送时会切换到目标窗口，自动粘贴指令并回车。请先处理输入框中的草稿。
   - 桌面端关闭时，QuotaPilot 通过本机 Codex CLI 的 `codex exec resume` 继续原线程。在 QuotaPilot 新建的对话，首条指令也使用 CLI。
3. **Antigravity CLI（可选 · 用于 Gemini / Antigravity 对话与直连额度）**
   - Gemini / Antigravity **无需加入 Magpie**。如需使用，只需安装官方 `agy` CLI 并登录即可：
     ```powershell
     irm https://antigravity.google/cli/install.ps1 | iex
     agy login
     ```

---

## 核心功能一览

### 1. 工作日模式

- 默认周一至周五 `10:00–18:00` 暂停排队任务，下班后继续执行。
- 默认从 `04:57` 起，按 Magpie 的账号数据检查 5 小时窗口。仅在已有窗口能于上班前留出 3 分钟余量时继续使用，并在重置前停止调度。实际重置时间由服务端决定。
- 默认 `10:00` 通过 Magpie 分别给启用、可用且尚未计时的付费账号发送「你好」。每个账号在各自重置时间后 1 分钟再次检查，已开始计时的账号跳过本轮。当天记录保存在本机。

### 2. 疯狂榨干模式

- 知道账号重置时间后，可以设定截止时间（如明早 `08:00`）。截止前临时关闭工作日保护，周额度预留降至 `0%`，加快额度检查。
- 到时向运行中的任务发出停止请求，暂停剩余队列并切回工作日模式。核对原对话的停止状态后，按需点击「恢复」。

### 3. 在原对话排队与续跑

- 队首显示发送方式，核对原线程和指令内容后显示「已收到」。点击「原对话」查看过程，遇到发送结果待确认时，请先查看原对话再重试。
- QuotaPilot 显示最新公开进度和最近结论。原窗口还没有文字进度时，可查看本轮已执行的命令数。暂停或额度中断后保留上次进度。
- 旧版曾在分支运行的未完成任务会暂停。可点「旧分支」核对进度，恢复后向原对话发送队首指令。
- **保留原生置顶顺序 + 同步改名**：完整同步 Codex 置顶顺序（置顶在上、其余按最新活跃）与 Antigravity 活跃对话，自动标出触及上限待继续的红色 `!` 对话。
- **聊天式极速排队**：选中目标对话框，底部输入指令按 `Enter` 加入排队（`Shift+Enter` 换行、`↑` 键翻找历史发过的指令），支持自定义可持久化的快捷指令芯片（如深度审查仅本地预览、审查优化并留回退、持续出多版本、写验收汇总等）。

保持 QuotaPilot 运行，开启「自动排队」并恢复目标队列。调度时间允许时，程序按下表处理排队指令。

| 遇到的情况 | QuotaPilot 的处理方式 |
| --- | --- |
| 发送前额度已耗尽 | 等 Magpie 检测到可用额度，再发送原指令。 |
| 执行中遇到 `429` 或额度上限 | 把当前指令留在队首，保留上次进度。额度恢复后，在原对话发送「高级设置」中的「429 恢复续跑指令」。再次耗尽时继续等待。 |
| 等待额度时重启 QuotaPilot | 重新读取队列并检查额度。 |
| Codex 返回本轮最终回复 | 保存为「最近结论」，再检查下一条指令。 |
| 本轮结束时缺少最终回复和额度错误信息 | 标记为失败，暂停后续发送，等待你核对原对话。 |
| 手动暂停或已到榨干截止时间 | 保留队列，等待你点击「恢复」。 |

直接在 Codex 里手动发起的任务若因额度中断，请在 QuotaPilot 选中同一对话，排一条「继续」。如果希望收到最终回复后继续追问，可以开启「发完队列后自动循环追问」。

### 4. 暂停、停止与托盘

- QuotaPilot 一次运行一个实例。默认关闭窗口后常驻托盘，可以在窗口标题和托盘提示中核对版本号。
- 关闭「自动排队」会停发新指令。对话顶部的「暂停」和队首的「停止」都会暂停该队列并请求中断当前指令。「一键急停」会关闭自动排队并对所有运行中的任务发出停止请求。
- Codex 原窗口回传中断事件后，指令保留在队首等待恢复。若显示「停止待确认」，点「重试停止」或打开原对话检查。

---

## 下载与快速上手

### 直接下载便携版 EXE（Windows x64）

1. 下载 [QuotaPilot-1.0.3-x64.exe](https://github.com/ysz18520/QuotaPilot/releases/download/v1.0.3/QuotaPilot-1.0.3-x64.exe)。更新说明和 SHA-256 校验值见 [最新 Release](https://github.com/ysz18520/QuotaPilot/releases/latest)。
2. 从旧版升级时，先右键托盘图标选择「彻底退出」，再双击新文件，确认窗口标题显示 `QuotaPilot v1.0.3`。
3. 打开 Magpie 和 Codex 桌面端，在 QuotaPilot 选中已有对话，输入指令并按 `Enter` 排队。点击「原对话」可查看执行过程。

### 从源码构建

```powershell
git clone https://github.com/ysz18520/QuotaPilot.git
cd QuotaPilot
npm install
npm start        # 本地开发运行
npm run dist     # 打包便携版 Windows EXE 至 dist/
```

---

## 隐私与安全声明

- QuotaPilot 在本机调度。任务指令通过 Codex 或 Antigravity 发送，工作日打点通过 Magpie 网关发送。
- 队列、输入历史、快捷指令、进度、结论及运行日志保存在本机 `%APPDATA%\QuotaPilot\data\`。日志可能包含任务原文。
- 账号登录由本机的 Magpie、Codex 和 Antigravity 管理。

---

## 设计铁律

本项目坚持 **[DESIGN_PRINCIPLES.md](./DESIGN_PRINCIPLES.md)** 中的核心原则：**如无必要，勿增实体**——界面克制简洁，拒绝废话小字与低频选项堆砌。
