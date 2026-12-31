const { app, BrowserWindow, Menu, Tray, dialog, nativeImage, shell, session } = require("electron");
const { fork, execFile } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

let window, tray, server;
let quitting = false;
const home = app.getPath("userData");
const workspace = path.join(home, "Workspace");
const portFile = path.join(home, "runtime-port");
const windows = process.platform === "win32";
if (windows) app.setAppUserModelId("app.yours.personal");
const cli = path.join(__dirname, "bin", windows ? "agent-browser.exe" : "agent-browser");

function systemEnv() {
  if (!windows) return { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" };
  // Keep Windows profile and tool discovery working without inheriting API keys.
  const names = ["SystemRoot", "WINDIR", "ComSpec", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
    "ProgramFiles", "ProgramData", "TEMP", "TMP", "PATH", "PATHEXT", "USERNAME", "USERDOMAIN"];
  return Object.fromEntries(names.filter(name => process.env[name]).map(name => [name, process.env[name]]));
}

function show() {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function start() {
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  const port = fs.existsSync(portFile) ? Number(fs.readFileSync(portFile, "utf8")) : 0;
  const env = {
    HOME: app.getPath("home"), TMPDIR: app.getPath("temp"), LANG: process.env.LANG || "en_US.UTF-8",
    ...systemEnv(),
    ELECTRON_RUN_AS_NODE: "1", NODE_ENV: "production", YOURS_WORKSPACE: workspace,
    YOURS_SKILLS_DIR: path.join(__dirname, "skills"), YOURS_FEED_SKILLS_DIR: path.join(__dirname, "feed-skills"),
    PORT: String(Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 0),
  };
  return new Promise((resolve, reject) => {
    server = fork(path.join(__dirname, "server/index.js"), ["--yours-desktop"], {
      cwd: home, env, windowsHide: true, execArgv: [], stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    const timer = setTimeout(() => reject(new Error("Yours 服务启动超时")), windows ? 90000 : 30000);
    server.once("error", reject);
    server.once("message", data => {
      clearTimeout(timer);
      fs.writeFileSync(portFile, new URL(data.url).port, { mode: 0o600 });
      resolve(data);
    });
    server.once("exit", () => {
      clearTimeout(timer);
      server = null;
      if (quitting) return app.quit();
      if (window) {
        dialog.showErrorBox("Yours 服务已停止", "请重新打开 Yours。");
        app.quit();
      } else reject(new Error("无法启动本地服务"));
    });
  });
}

function menus() {
  const open = { label: "打开 Yours", click: show };
  const folder = { label: "打开工作区", click: () => shell.openPath(workspace) };
  const quit = { label: "退出 Yours", role: "quit" };
  const install = { label: "安装浏览器组件…", click: item => {
    item.enabled = false;
    execFile(cli, ["install"], { timeout: 600000, cwd: home, windowsHide: true }, error => {
      item.enabled = true;
      dialog.showMessageBox({ type: error ? "error" : "info", message: error ? "浏览器安装失败，请检查网络后重试。" : "浏览器组件已就绪。" });
    });
  } };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: "Yours", submenu: [{ role: "about" }, { type: "separator" }, folder, install,
      { label: "登录时打开", type: "checkbox", checked: app.getLoginItemSettings().openAtLogin,
        click: item => app.setLoginItemSettings({ openAtLogin: item.checked }) },
      { type: "separator" }, windows ? { label: "隐藏到托盘", click: () => window.hide() } : { role: "hide" }, quit] },
    { label: "编辑", role: "editMenu" }, { label: "显示", submenu: [{ role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { role: "togglefullscreen" }] },
    { label: "窗口", submenu: [open, { role: "minimize" }, { role: "close" }] },
  ]));
  const image = nativeImage.createFromPath(path.join(__dirname, windows ? "Yours.ico" : "tray.png"));
  if (!windows) image.setTemplateImage(true);
  tray = new Tray(image);
  if (windows) tray.on("click", show);
  tray.setToolTip("Yours");
  tray.setContextMenu(Menu.buildFromTemplate([open, folder, { type: "separator" }, quit]));
}

async function launch() {
  const { url, key } = await start();
  const client = session.defaultSession;
  client.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = details.requestHeaders;
    for (const name of Object.keys(headers)) if (name.toLowerCase() === "x-yours-desktop") delete headers[name];
    const origin = new URL(details.url).origin;
    if (origin === url || origin === url.replace("http:", "ws:")) headers["X-Yours-Desktop"] = key;
    callback({ requestHeaders: headers });
  });
  client.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(contents === window?.webContents && details.isMainFrame && permission === "media" &&
      details.mediaTypes?.every(type => type === "audio") && new URL(contents.getURL()).origin === url);
  });
  window = new BrowserWindow({ width: 1250, height: 820, minWidth: 720, minHeight: 520, show: false,
    icon: windows ? path.join(__dirname, "Yours.ico") : undefined,
    title: "Yours", webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false } });
  window.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:\/\//i.test(target) && new URL(target).origin !== url) void shell.openExternal(target);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", event => event.preventDefault());
  window.on("close", event => {
    if (!quitting) { event.preventDefault(); window.hide(); }
  });
  menus();
  await window.loadURL(url);
  show();
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", show);
  app.on("activate", show);
  app.on("before-quit", event => {
    if (!server) { quitting = true; return; }
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    // Windows terminates immediately on SIGTERM. IPC disconnect runs the server's flush/close path.
    if (server.connected) server.disconnect();
    setTimeout(() => server?.kill("SIGKILL"), 8000).unref();
  });
  app.whenReady().then(launch).catch(error => {
    dialog.showErrorBox("无法打开 Yours", error.message);
    app.quit();
  });
}
