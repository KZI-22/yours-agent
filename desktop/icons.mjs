import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { Data } from "resedit";

const source = fs.readFileSync(new URL("../public/yours.svg", import.meta.url), "utf8");
const outline = source.match(/<path [^>]+\/>/)[0];
const pathFor = (color) => outline.replace(/fill="[^"]+"/, `fill="${color}"`);
export const ink = "#123F42";
export const paper = "#F8F5EA";

function svg(size, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}">
  <title>Yours</title>
  ${body}
</svg>\n`;
}

export function mark(color, background) {
  if (!background) return svg(100, pathFor(color));
  return svg(150, `<rect width="150" height="150" fill="${background}"/>
  <g transform="translate(25 25)">${pathFor(color)}</g>`);
}

export function appIcon(mac) {
  // Preserve the approved 80:116 mark-to-tile ratio and slight optical offset.
  const tile = mac ? 'x="92" y="92" width="840" height="840" rx="190"' : 'width="1024" height="1024"';
  const transform = mac ? "translate(229 229) scale(5.8)" : "translate(168 168) scale(7.06)";
  return svg(1024, `<rect ${tile} fill="${ink}"/>
  <g transform="${transform}">${pathFor(paper)}</g>`);
}

function raster(data, size) {
  // Rasterize near 2K before downsampling, including the 16 px favicon.
  const width = Number(data.match(/viewBox="0 0 (\d+)/)[1]);
  const density = Math.ceil(72 * 2048 / width);
  return sharp(Buffer.from(data), { density }).resize(size).png();
}

export function png(data, size, file) {
  return raster(data, size).toFile(file);
}

export async function renderWindowsIcon(dir) {
  const icon = new Data.IconFile();
  for (const size of [16, 20, 24, 32, 40, 48, 64, 128, 256]) {
    const image = await raster(appIcon(false), size).toBuffer();
    icon.icons.push({ data: Data.RawIconItem.from(image, size, size, 32) });
  }
  const file = path.join(dir, "Yours.ico");
  fs.writeFileSync(file, Buffer.from(icon.generate()));
  return file;
}

export async function renderIcons(dir, trayDir) {
  fs.mkdirSync(dir, { recursive: true });
  const icon = appIcon(true);
  for (const scale of [1, 2]) {
    const suffix = scale === 1 ? "" : "@2x";
    await png(mark("#000000"), 18 * scale, path.join(trayDir, `tray${suffix}.png`));
    for (const size of [16, 32, 128, 256, 512]) {
      await png(icon, size * scale, path.join(dir, `icon_${size}x${size}${suffix}.png`));
    }
  }
}
