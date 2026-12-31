import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@teyrin/design-system/tokens.css";
import "../../../desktop/src/renderer/markdown/markdown.css";
import "./share.css";
import { linkAddress, parseShareInvite } from "./invite";
import { loadSaved } from "./room";
import { SharePage } from "./SharePage";

const invite = parseShareInvite(location.hash);
// The invite lets anybody in, so it shouldn't stay on screen or in history.
history.replaceState(null, "", `${location.pathname}${location.search}`);

const dark = matchMedia("(prefers-color-scheme: dark)");
const applyTheme = () => {
  document.documentElement.dataset["theme"] = dark.matches ? "dark" : "light";
};
dark.addEventListener("change", applyTheme);
applyTheme();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SharePage
      invite={invite}
      link={linkAddress(location)}
      saved={invite ? undefined : loadSaved(sessionStorage)}
    />
  </StrictMode>,
);
