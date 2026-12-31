import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { packager } from "@electron/packager";
import { renderIcons, renderWindowsIcon } from "./icons.mjs";

const { platform, arch } = process;
const windows = platform === "win32" && arch === "x64";
if (!windows && !(platform === "darwin" && arch === "arm64")) {
  throw new Error("Build on Windows x64 or an Apple Silicon Mac.");
}
const root = path.dirname(import.meta.dirname);
const release = path.join(root, "release");
fs.mkdirSync(release, { recursive: true });
const temp = fs.mkdtempSync(path.join(windows ? release : os.tmpdir(), "yours-desktop-"));
const stage = path.join(temp, "app");
const run = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, stdio: "inherit" });
const copy = (src, dest = src) => fs.cpSync(path.join(root, src), path.join(stage, dest), { recursive: true });
const settings = JSON.parse(fs.readFileSync(path.join(root, "package.json")));
const { version } = settings;
const { electron } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "package.json"))).devDependencies;

async function icon() {
  if (windows) return renderWindowsIcon(stage);
  const dir = path.join(temp, "Yours.iconset");
  await renderIcons(dir, stage);
  run("iconutil", ["-c", "icns", dir]);
  return path.join(temp, "Yours.icns");
}

function packageMac(dir) {
  const bundle = path.join(dir, "Yours.app");
  run("codesign", ["--force", "--deep", "--sign", "-", bundle]);
  run("codesign", ["--verify", "--deep", "--strict", bundle]);
  const dmg = path.join(release, `Yours-${version}-arm64.dmg`);
  const image = path.join(temp, "image");
  fs.mkdirSync(image);
  run("ditto", [bundle, path.join(image, "Yours.app")]);
  fs.symlinkSync("/Applications", path.join(image, "Applications"));
  run("hdiutil", ["create", "-ov", "-fs", "HFS+", "-volname", "Yours", "-srcfolder", image, "-format", "UDZO", dmg]);
  console.log(bundle, dmg);
}

function packageWindows(dir) {
  const zip = path.join(release, `Yours-${version}-win32-x64.zip`);
  const archive = path.join(temp, "Yours.zip");
  run("tar.exe", ["-a", "-cf", archive, "-C", release, path.basename(dir)]);
  fs.renameSync(archive, zip);
  console.log(path.join(dir, "Yours.exe"), zip);
}

try {
  fs.mkdirSync(stage);
  // Stage from an allowlist, never copy the developer's working tree or private data.
  copy("package.json");
  copy("package-lock.json");
  // Run JS entry points directly. Windows npm.cmd and tsc.cmd require a shell.
  run(process.execPath, [process.env.npm_execpath, "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], stage);
  fs.unlinkSync(path.join(stage, "package-lock.json"));
  run(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "desktop/tsconfig.json", "--outDir", stage]);
  // TypeScript also emits the root manifest imported by model-request.ts.
  fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify({
    name: "yours", productName: "Yours", main: "main.cjs", version, type: "module", dependencies: settings.dependencies,
  }));
  copy("server/browser-config.json");
  copy("LICENSE");
  copy("desktop/main.cjs", "main.cjs");
  const cli = windows ? "agent-browser.exe" : "agent-browser";
  const target = windows ? "win32-x64-msvc" : "darwin-arm64";
  copy(`desktop/node_modules/@agent-browser/cli-${target}/bin/${cli}`, `bin/${cli}`);
  copy("dist");
  const skills = execFileSync("git", ["ls-files", "-z", "skills", "feed-skills"], { cwd: root, encoding: "utf8" });
  for (const file of skills.split("\0").filter(Boolean)) copy(file);
  const [dir] = await packager({ dir: stage, out: release, overwrite: true, name: "Yours", platform,
    tmpdir: windows ? path.join(temp, "packager") : undefined,
    arch, appBundleId: "app.yours.personal", appVersion: version, electronVersion: electron,
    win32metadata: { CompanyName: "Karl (KZI-22)" },
    download: { checksums: JSON.parse(fs.readFileSync(new URL("./node_modules/electron/checksums.json", import.meta.url))) },
    // Vite already bundled the UI icons. Skip thousands of files during Explorer extraction.
    ignore: windows ? /^\/node_modules\/(?:lucide-react\/|.*(?:\.d\.[cm]?ts|\.map)$)/i : undefined,
    prune: false, asar: false, icon: await icon(),
    extendInfo: { NSMicrophoneUsageDescription: "Yours 使用麦克风进行语音输入和实时对话。" },
  });
  if (windows) packageWindows(dir);
  else packageMac(dir);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
