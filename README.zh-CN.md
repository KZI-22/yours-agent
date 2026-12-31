<h1 align="center"><img src="public/yours.svg" width="36" alt="" /> Yours</h1>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  Yours 是一个可以自己部署的个人智能体。它记得你们聊过什么，也能在你离开对话后继续工作。
</p>

<p align="center">
  <a href="#系统架构">系统架构</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#桌面预览版">桌面预览版</a> ·
  <a href="#隐私与权限">隐私与权限</a> ·
  <a href="#验证">验证</a>
</p>

[![Yours 架构：主智能体通过记忆金字塔回查对话，后台任务通过持久化的 Outbox 将结果送回原会话。](assets/yours-architecture.png)](assets/yours-architecture.png)

## 系统架构

> 帮我盯着这个项目的版本更新。测试版跳过，出了正式版就在这里告诉我。

在标准模式下，Yours 会先请你确认试运行，再请你确认开启持续监测。你也可以选择「本轮都允许」。监测启动后，就可以关掉聊天标签页了。后台任务会逐一核对新版本，只把正式版的消息发回这段对话。你可以接着问：「跟我们上个月聊的那个版本比，改了什么？」

**记忆金字塔（Memory pyramid）**

Yours 在上下文中保留用户画像（`memory.md`）和精简的[时间线](server/timeline.ts)。要核对上个月聊过的细节，它可以沿着时间线找到当天的笔记，再[回看对话原文](server/recall-tools.ts)。[记忆整理（Consolidation）](server/consolidation.ts)从已完成的对话中提炼每日笔记、更新画像。[Dreaming](server/dreaming.ts) 在夜间回顾互动，按需更新 `alignment.md`，记录怎样与你交流更合适。每轮对话开始时，Yours 都会把这份指南读入[系统提示词](server/agent.ts)。

**后台任务（Background workers）**

[Hooks](server/background/hooks.ts) 监测变化，[Cron](server/background/cron.ts) 按计划执行任务。[Afterthought](server/afterthought-scheduler.ts) 在对话空闲时回顾之前的讨论，必要时主动跟进未解决的问题。[Browser Worker](server/background/browser-worker.ts) 可以在你聊天时操作网页，需要登录时再请你接管。

**消息投递（Delivery）**

后台任务在同一个 [SQLite 事务](server/background/store.ts)中保存执行结果，并将需要投递的事件写入 Outbox。你的消息优先，[投递程序](server/background/yours-delivery.ts)会等原会话空闲后再送达结果。投递失败会重试，重启后通过事件 ID 避免重复回复。Inbox 是一个查询视图，只展示已投递的非静默事件。已读状态与投递状态分开记录。

## 快速开始

准备好 **Node.js 22.19+** 和 npm，在项目根目录运行：

```bash
npm ci
cp -n env.example .env
npm run dev
```

打开 [localhost:5173](http://localhost:5173)，点击「配置模型」，接入模型服务商或本地模型。Vite 会将 API 请求转发到 `127.0.0.1:8787`。可选配置见 [env.example](env.example)。

<details>
<summary>浏览器自动化与 OAuth 授权</summary>

要在 Web 版中使用交互式浏览器，依次运行 `npm install -g agent-browser@0.45.0` 和 `agent-browser install`。Yours 使用独立的浏览器配置。需要登录时，选择「浏览器 → 接管」，完成登录后点击「交还给 Yours」。

如果模型服务商使用 OAuth，需要先在终端授权一次，例如：

```bash
npm run auth -- login openai-codex
```

</details>

## 桌面预览版

| 平台 | [v0.1.1 下载](https://github.com/KZI-22/yours-agent/releases/tag/v0.1.1) | 使用方法 |
| --- | --- | --- |
| Windows x64 | [Yours-0.1.1-win32-x64.zip](https://github.com/KZI-22/yours-agent/releases/download/v0.1.1/Yours-0.1.1-win32-x64.zip) | 完整解压 ZIP 后双击 `Yours.exe`。 |
| macOS（Apple 芯片） | [Yours-0.1.1-arm64.dmg](https://github.com/KZI-22/yours-agent/releases/download/v0.1.1/Yours-0.1.1-arm64.dmg) | 打开 DMG，将 Yours 拖入「应用程序」。 |

桌面版内置运行环境，使用独立的用户数据目录。首次打开时选择「配置模型」连接模型。需要操作网页时，选择「Yours → 安装浏览器组件…」。关闭窗口后，Yours 会继续在后台运行。

**Windows** 预览版尚未签名。单击系统托盘图标可恢复窗口，右键选择「退出 Yours」可完全退出。脚本监控需要 Git for Windows，运行信息流中的 Python 脚本需要将 Python 3 加入 PATH。

**Mac** 预览版使用临时签名（ad hoc），尚未通过 Apple 公证。首次打开请右键点击应用选择「打开」，或在系统设置 → 隐私与安全性中允许。按 `⌘Q` 可完全退出。

<details>
<summary>自己构建桌面应用</summary>

在目标平台准备好 Node.js 24+、npm 和 Git。Mac 还需要 Xcode Command Line Tools，Windows 使用系统自带的 `tar.exe`。

```bash
npm ci
npm --prefix desktop ci
npm --prefix desktop run build
```

应用和 Windows ZIP 或 Mac DMG 会生成到 `release/`。在 Windows 上可运行 `npm --prefix desktop run smoke:win` 验证打包后的应用。

</details>

## 隐私与权限

- **仅供单人在本机使用。** 独立运行的 Web API 没有身份验证，请勿对外开放。请妥善保护 `.data/`，其中包含对话、记忆和凭据。
- **后台任务需要服务持续运行，机器保持唤醒。** 任务可能产生额外的模型调用和网络请求。你选择的模型服务商会收到每次请求所需的上下文。
- **Shell 命令不受沙箱限制。** `YOURS_WORKSPACE` 只限制文件工具的访问范围。命令和监测脚本拥有运行服务的系统账户的权限。点击模型选择器旁的盾牌图标可查看[工具权限](server/tool-permissions.ts)。

## 验证

先运行测试套件，再用模拟模型验证对话流程，最后执行类型检查并构建 Web 版：

```bash
npm test
npm run smoke
npm run build
```
