<h1 align="center"><img src="public/yours.svg" width="36" alt="" /> Yours</h1>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  A self-hosted personal agent that remembers past conversations and keeps working between messages.
</p>

<p align="center">
  <a href="#architecture">Architecture</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#desktop-preview">Desktop preview</a> ·
  <a href="#privacy-and-permissions">Privacy</a> ·
  <a href="#verification">Verification</a>
</p>

[![Yours architecture: the main agent recalls conversations through a memory pyramid. Background workers send reports through a durable outbox to the original chat.](assets/yours-architecture.png)](assets/yours-architecture.png)

## Architecture

> Watch this project’s releases. Skip the betas. When a stable version ships, tell me here.

In Standard mode, Yours asks you to approve a test run and then the ongoing
watch, unless you approve the whole turn. Once the watch is running, you can
close the chat tab. A worker checks new releases against your request. Yours
reports stable releases in the original chat, where you can ask, “What changed
since the version we discussed last month?”

**Memory pyramid.** Yours keeps your profile (`memory.md`) and a compact
[timeline](server/timeline.ts) in context. To check an old decision, it can
follow the timeline to a daily note, then [read the original messages](server/recall-tools.ts).
[Consolidation](server/consolidation.ts) turns completed conversations into
daily notes and updates your profile. At night, [Dreaming](server/dreaming.ts)
reviews past interactions and can update `alignment.md`, a guide to how Yours
should respond to you. Yours loads that guide into its [system prompt](server/agent.ts) each turn.

**Background workers.** [Hooks](server/background/hooks.ts) watch for changes.
[Cron](server/background/cron.ts) runs scheduled tasks. [Afterthought](server/afterthought-scheduler.ts)
revisits a quiet conversation and can follow up on an open question. The
[Browser Worker](server/background/browser-worker.ts) handles websites while
you chat and hands control back to you for sign-in.

**Message delivery.** A worker saves its result and any outbox event in one
[SQLite transaction](server/background/store.ts). The [delivery loop](server/background/yours-delivery.ts)
waits for the original chat to be free, retries failed deliveries and uses event
IDs to avoid duplicate replies after a restart. The inbox is a view of delivered,
non-silent events. Reading a message is separate from delivering it.

## Quick start

From a checkout with **Node.js 22.19+** and npm:

```bash
npm ci
cp -n env.example .env
npm run dev
```

Open [localhost:5173](http://localhost:5173), choose **配置模型** (Configure model),
and connect a provider or a local model. Vite proxies API requests to
`127.0.0.1:8787`. See [env.example](env.example) for optional settings.

<details>
<summary>Browser automation and OAuth</summary>

For interactive browsing in the web version, run `npm install -g agent-browser@0.45.0`
and `agent-browser install`. Yours uses a separate browser profile. Choose
**浏览器 → 接管** to sign in yourself, then return control to Yours.

For an OAuth provider, authorize it once from the terminal, for example:

```bash
npm run auth -- login openai-codex
```

</details>

## Desktop preview

| Platform | [v0.1.1 downloads](https://github.com/KZI-22/yours-agent/releases/tag/v0.1.1) | Get started |
| --- | --- | --- |
| Windows x64 | [Yours-0.1.1-win32-x64.zip](https://github.com/KZI-22/yours-agent/releases/download/v0.1.1/Yours-0.1.1-win32-x64.zip) | Extract the entire ZIP and open `Yours.exe`. |
| macOS on Apple Silicon | [Yours-0.1.1-arm64.dmg](https://github.com/KZI-22/yours-agent/releases/download/v0.1.1/Yours-0.1.1-arm64.dmg) | Open the DMG and drag Yours to Applications. |

Both apps bundle their runtime and use a separate profile. Choose **配置模型**
to connect a model. For browsing, choose **Yours → 安装浏览器组件…**.
Closing the window keeps Yours running in the background.

**Windows.** This preview is unsigned. Click the system tray icon to reopen
Yours, or right-click and choose **退出 Yours** to quit. Scripted watches
require Git for Windows. Python feed scripts require Python 3 on PATH.

**Mac.** This preview is ad-hoc signed and has not been notarized by Apple.
On first launch, right-click the app and choose **Open**, or allow it in
System Settings → Privacy & Security. Press `⌘Q` to quit.

<details>
<summary>Build the desktop app yourself</summary>

Use Node.js 24+, npm and Git on the target platform. On Mac, also install
Xcode Command Line Tools. On Windows, use the built-in `tar.exe`.

```bash
npm ci
npm --prefix desktop ci
npm --prefix desktop run build
```

Look in `release/` for the app and its Windows ZIP or Mac DMG. On Windows,
run `npm --prefix desktop run smoke:win` to check the packaged app.

</details>

## Privacy and permissions

- **Single user, local machine.** The standalone web API has no authentication.
  Keep it private and protect `.data/`, which contains chats, memory and credentials.
- **Background work needs a running server and an awake machine.** Workers can
  make additional model calls and web requests. Your chosen provider receives
  the context needed for each request.
- **Shell access is not sandboxed.** `YOURS_WORKSPACE` confines file tools, but
  commands and watch scripts run with the server account’s permissions. Use the
  shield beside the model picker to review [tool access](server/tool-permissions.ts).

## Verification

Run the test suite, exercise the agent loop with a simulated provider, then
type-check and build the web app:

```bash
npm test
npm run smoke
npm run build
```
