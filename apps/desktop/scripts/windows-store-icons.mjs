// Draws the pictures Windows and the Microsoft Store show for Teyrin from the
// one logo. Run it again only if the logo changes; the results are committed.
//
//   node scripts/windows-store-icons.mjs
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { chromium } from "@playwright/test";

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const packageFolder = join(desktopRoot, "packaging", "windows-store", "appx");
const listingFolder = join(desktopRoot, "../../docs/store/microsoft-store");
const mark = `data:image/png;base64,${readFileSync(
  join(desktopRoot, "src/renderer/assets/teyrin-mark-v2.png"),
).toString("base64")}`;

const NIGHT = "#08131b";
/** name, width, height, share of the shorter side the logo fills, shape */
const pictures = [];
const add = (folder, name, width, height, fill, shape) =>
  pictures.push({ fill, height, path: join(folder, name), shape, width });

for (const scale of [100, 125, 150, 200, 400]) {
  const at = (size) => Math.round((size * scale) / 100);
  const file = (name) => `${name}.scale-${scale}.png`;
  add(packageFolder, file("StoreLogo"), at(50), at(50), 0.94, "plate");
  add(packageFolder, file("Square44x44Logo"), at(44), at(44), 0.94, "plate");
  // Tiles sit on the manifest's own dark background.
  add(packageFolder, file("SmallTile"), at(71), at(71), 0.72, "bare");
  add(packageFolder, file("Square150x150Logo"), at(150), at(150), 0.6, "bare");
  add(packageFolder, file("Wide310x150Logo"), at(310), at(150), 0.6, "bare");
  add(packageFolder, file("LargeTile"), at(310), at(310), 0.5, "bare");
  add(packageFolder, file("SplashScreen"), at(620), at(300), 0.55, "bare");
}
for (const size of [16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 80, 96, 256]) {
  for (const form of ["", "_altform-unplated", "_altform-lightunplated"]) {
    const name = `Square44x44Logo.targetsize-${size}${form}.png`;
    add(packageFolder, name, size, size, 1, "plate");
  }
}
add(listingFolder, "icon-300.png", 300, 300, 1, "full");

mkdirSync(packageFolder, { recursive: true });
mkdirSync(listingFolder, { recursive: true });
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  for (const { fill, height, path, shape, width } of pictures) {
    const side = Math.min(width, height);
    const plate = Math.round(side * fill);
    // The logo file has a wide empty edge, so it is drawn larger than its box.
    const logo = shape === "bare" ? plate * 1.35 : plate * 1.02;
    await page.setViewportSize({ height, width });
    await page.setContent(`<style>
      html,body{margin:0;height:100%;background:${shape === "full" ? NIGHT : "transparent"}}
      body{display:grid;place-items:center;overflow:hidden}
      div{display:grid;place-items:center;overflow:hidden;width:${shape === "bare" ? width : plate}px;
        height:${shape === "bare" ? height : plate}px;border-radius:${shape === "plate" ? "22%" : 0};
        background:${shape === "bare" ? "transparent" : NIGHT}}
      img{width:${logo}px;height:${logo}px}
    </style><div><img src="${mark}"></div>`);
    await page.locator("img").evaluate((image) => image.decode());
    await page.screenshot({ omitBackground: true, path });
  }
  console.log(`Drew ${pictures.length} pictures.`);
} finally {
  await browser.close();
}
