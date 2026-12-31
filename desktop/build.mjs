import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { packager } from "@electron/packager";
import { renderIcons } from "./icons.mjs";

if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("Build on an Apple Silicon Mac.");
const root = path.dirname(import.meta.dirname);
const release = path.join(root, "release");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "yours-mac-"));
const stage = path.join(temp, "app");
const run = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, stdio: "inherit" });
const copy = (src, dest = src) => fs.cpSync(path.join(root, src), path.join(stage, dest), { recursive: true });
const settings = JSON.parse(fs.readFileSync(path.join(root, "package.json")));
const { version } = settings;
const { electron } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "package.json"))).devDependencies;

async function icon() {
  const dir = path.join(temp, "Yours.iconset");
  await renderIcons(dir, stage);
  run("iconutil", ["-c", "icns", dir]);
  return path.join(temp, "Yours.icns");
}

try {
  fs.mkdirSync(stage);
  // Stage from an allowlist, never copy the developer's working tree or private data.
  copy("package.json");
  copy("package-lock.json");
  run("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], stage);
  fs.unlinkSync(path.join(stage, "package-lock.json"));
  run("node_modules/.bin/tsc", ["-p", "desktop/tsconfig.json", "--outDir", stage]);
  // TypeScript also emits the root manifest imported by model-request.ts.
  fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify({
    name: "yours", productName: "Yours", main: "main.cjs", version, type: "module", dependencies: settings.dependencies,
  }));
  copy("server/browser-config.json");
  copy("desktop/main.cjs", "main.cjs");
  copy("desktop/node_modules/@agent-browser/cli-darwin-arm64/bin/agent-browser", "bin/agent-browser");
  copy("dist");
  const skills = execFileSync("git", ["ls-files", "-z", "skills", "feed-skills"], { cwd: root, encoding: "utf8" });
  for (const file of skills.split("\0").filter(Boolean)) copy(file);
  const [dir] = await packager({ dir: stage, out: release, overwrite: true, name: "Yours", platform: "darwin",
    arch: "arm64", appBundleId: "app.yours.personal", appVersion: version, electronVersion: electron,
    prune: false, asar: false, icon: await icon(),
    extendInfo: { NSMicrophoneUsageDescription: "Yours 使用麦克风进行语音输入和实时对话。" },
  });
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
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
