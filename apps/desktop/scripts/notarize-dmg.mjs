// electron-builder's afterAllArtifactBuild hook. It returns extra files to
// publish; there are none.
import { notarizeMacDmgs } from "./notarize.mjs";

export default async function afterAllArtifactBuild(buildResult) {
  await notarizeMacDmgs(buildResult);
  return [];
}
