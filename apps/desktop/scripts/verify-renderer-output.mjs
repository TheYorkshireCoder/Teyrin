import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rendererRoot = resolve("dist", "renderer");
const assetsRoot = join(rendererRoot, "assets");

export async function verifyRendererOutput({
  htmlPath = join(rendererRoot, "index.html"),
  assetsPath = assetsRoot,
} = {}) {
  const html = await readFile(htmlPath, "utf8");
  const referencedAssets = new Set(
    [...html.matchAll(/(?:src|href)=(["'])(?:\.\/)?assets\/(.*?)\1/gu)].map(
      (match) => match[2].replace(/[?#].*$/u, ""),
    ),
  );
  const assetEntries = await readdir(assetsPath, { withFileTypes: true });
  const packagedAssets = assetEntries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  const pending = [...referencedAssets];
  while (pending.length > 0) {
    const asset = pending.shift();
    if (!asset || !packagedAssets.includes(asset)) continue;
    if (!/\.(?:css|js)$/u.test(asset)) continue;
    const source = await readFile(join(assetsPath, asset), "utf8");
    for (const candidate of packagedAssets) {
      if (!referencedAssets.has(candidate) && source.includes(candidate)) {
        referencedAssets.add(candidate);
        pending.push(candidate);
      }
    }
  }
  const staleAssets = packagedAssets.filter(
    (asset) => !referencedAssets.has(asset),
  );
  const missingAssets = [...referencedAssets].filter(
    (asset) => !packagedAssets.includes(asset),
  );

  if (referencedAssets.size === 0) {
    throw new Error("Renderer HTML does not reference any packaged asset.");
  }
  if (missingAssets.length > 0 || staleAssets.length > 0) {
    throw new Error(
      `Renderer output is not closed: missing=${missingAssets.join(",") || "none"}; stale=${staleAssets.join(",") || "none"}`,
    );
  }

  return { assets: packagedAssets };
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  const result = await verifyRendererOutput();
  console.log(`Renderer output verified (${result.assets.length} assets).`);
}
