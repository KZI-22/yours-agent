import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { appIcon, ink, mark, paper, png, renderIcons } from "../desktop/icons.mjs";

const root = path.dirname(import.meta.dirname);
const out = path.join(root, "release/Yours-Brand-B2");
const app = path.join(out, "app");
const svg = path.join(out, "svg");
for (const dir of [app, svg]) fs.mkdirSync(dir, { recursive: true });
fs.copyFileSync(path.join(root, "design/yours/brand.md"), path.join(out, "README.md"));
fs.copyFileSync(path.join(root, "public/yours.svg"), path.join(svg, "yours-adaptive.svg"));

for (const [name, color, background] of [
  ["ink", ink], ["paper", paper], ["black", "#000000"], ["white", "#FFFFFF"],
  ["on-light", ink, paper], ["on-dark", paper, ink],
]) {
  const data = mark(color, background);
  const dir = path.join(out, "png", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(svg, `yours-${name}.svg`), data);
  const sizes = background ? [96, 192, 512, 1024] : [16, 18, 24, 28, 32, 36, 46, 48, 56, 64, 92, 128, 256, 512, 1024];
  for (const size of sizes) await png(data, size, path.join(dir, `yours-${name}-${size}.png`));
}

for (const name of ["square", "macos"]) {
  const data = appIcon(name === "macos");
  fs.writeFileSync(path.join(app, `yours-${name}.svg`), data);
  for (const size of [128, 180, 192, 256, 512, 1024]) {
    await png(data, size, path.join(app, `yours-${name}-${size}.png`));
  }
}
const icons = path.join(app, "Yours.iconset");
await renderIcons(icons, app);
if (process.platform === "darwin") execFileSync("iconutil", ["-c", "icns", icons]);
console.log(out);
