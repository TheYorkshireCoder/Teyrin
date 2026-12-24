/* global chrome, document */

const byId = (id) => document.getElementById(id);
let tab;
let state;

function show() {
  const webPage = /^https?:/u.test(tab?.url ?? "");
  byId("status").textContent = state.problem
    ? state.problem
    : state.controlled
      ? "Teyrin is using its tabs now."
      : state.ready
        ? "Connected. Teyrin opens its own tabs, and asks before each new site."
        : state.paired
          ? "Waiting for Teyrin. Open it on this computer."
          : "Connect Teyrin on this computer to your Chrome.";
  byId("pair").hidden = state.paired && !state.problem;
  byId("share").hidden = !state.ready || !webPage;
  byId("share").textContent = state.shared
    ? "Take this tab back"
    : "Let Teyrin use this tab";
  byId("stop").hidden = !state.controlled;
  byId("again").hidden = !byId("pair").hidden;
}

async function ask(type, extra = {}) {
  state = await chrome.runtime.sendMessage({ tab: tab?.id, type, ...extra });
  show();
}

byId("pair").addEventListener("submit", (event) => {
  event.preventDefault();
  byId("status").textContent = "Connecting…";
  void ask("pair", { code: byId("code").value.trim() });
});
byId("share").addEventListener("click", () => {
  void ask(state.shared ? "unshare" : "share", { url: tab.url });
});
byId("stop").addEventListener("click", () => void ask("stop"));
byId("again").addEventListener("click", () => {
  byId("pair").hidden = false;
  byId("again").hidden = true;
});

void chrome.tabs
  .query({ active: true, currentWindow: true })
  .then(([active]) => {
    tab = active;
    return ask("state");
  });
