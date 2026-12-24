/* global chrome, crypto, WebSocket, setInterval, clearInterval, setTimeout, TextEncoder, URL */

/*
 * Teyrin's end inside the owner's Chrome. It does what Teyrin on this computer
 * asks, only in tabs Teyrin opened or the owner handed over, and only the
 * steps listed here. It cannot read cookies, history or other tabs.
 */

const ADDRESS = "ws://127.0.0.1:47623/teyrin-chrome";
const VERSION = 1;

/** Everything Teyrin may ask of a page. Cookies and storage are not here. */
const ALLOWED = new Set([
  "DOM.setFileInputFiles",
  "Emulation.setFocusEmulationEnabled",
  "Fetch.continueRequest",
  "Fetch.enable",
  "Fetch.failRequest",
  "Input.dispatchKeyEvent",
  "Input.dispatchMouseEvent",
  "Input.insertText",
  "Network.enable",
  "Page.captureScreenshot",
  "Page.createIsolatedWorld",
  "Page.enable",
  "Page.getFrameTree",
  "Page.getNavigationHistory",
  "Page.handleJavaScriptDialog",
  "Page.navigate",
  "Page.navigateToHistoryEntry",
  "Page.reload",
  "Page.setDownloadBehavior",
  "Runtime.enable",
  "Runtime.evaluate",
]);

const FORWARDED = new Set([
  "Fetch.requestPaused",
  "Network.loadingFailed",
  "Network.loadingFinished",
  "Network.requestWillBeSent",
  "Page.frameNavigated",
  "Page.javascriptDialogOpening",
  "Page.navigatedWithinDocument",
  "Page.windowOpen",
]);

/** Tab id → the address the owner handed over, or "" for Teyrin's own. */
const tabs = new Map();
const attached = new Set();
let allowTabs = false;
let controlled = false;
let problem = "";
let ready = false;
let socket;

const loaded = chrome.storage.session.get("tabs").then((saved) => {
  for (const [id, shared] of saved.tabs ?? []) tabs.set(id, shared);
});

function remember() {
  void chrome.storage.session.set({ tabs: [...tabs] });
}

function hex(bytes) {
  return Array.from(new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function proof(code, role, first, second) {
  const text = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    text.encode(code),
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["sign"],
  );
  return hex(
    await crypto.subtle.sign(
      "HMAC",
      key,
      text.encode(`${role}:${first}:${second}`),
    ),
  );
}

function send(message) {
  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message));
  }
}

function showState() {
  void chrome.action.setBadgeText({ text: controlled ? "ON" : "" });
  void chrome.action.setBadgeBackgroundColor({ color: "#0f766e" });
}

async function connect() {
  if (socket && socket.readyState <= WebSocket.OPEN) return;
  const { code } = await chrome.storage.local.get("code");
  if (!code) return;
  await loaded;
  const mine = hex(crypto.getRandomValues(new Uint8Array(16)));
  const link = new WebSocket(ADDRESS);
  socket = link;
  let theirs = "";
  // Messages keep this script awake while it is connected.
  const alive = setInterval(() => ready && send({ type: "alive" }), 20_000);
  link.onopen = () => send({ nonce: mine, type: "hello", version: VERSION });
  link.onmessage = async (event) => {
    const message = JSON.parse(event.data);
    if (ready) {
      if (message.type === "call") await answer(message);
      return;
    }
    if (message.type === "challenge") {
      theirs = String(message.nonce);
      if (message.proof !== (await proof(code, "teyrin", mine, theirs))) {
        problem = "That code does not match. Copy it from Teyrin again.";
        link.close();
        return;
      }
      send({
        proof: await proof(code, "chrome", theirs, mine),
        type: "proof",
      });
    } else if (message.type === "ready" && theirs) {
      ready = true;
      problem = "";
    }
  };
  link.onclose = (event) => {
    clearInterval(alive);
    if (socket !== link) return;
    if (event.code === 4003 || event.code === 4001) {
      problem = "That code does not match. Copy it from Teyrin again.";
    } else if (event.code === 4004) {
      problem = "This extension is out of date. Load it again from Teyrin.";
    }
    socket = undefined;
    ready = false;
    void stop();
  };
}

async function attach(id) {
  if (attached.has(id)) return;
  await chrome.debugger.attach({ tabId: id }, "1.3");
  attached.add(id);
}

async function group(id) {
  const existing = await chrome.tabGroups.query({ title: "Teyrin" });
  const tab = await chrome.tabs.get(id);
  const same = existing.find((entry) => entry.windowId === tab.windowId);
  const groupId = await chrome.tabs.group({
    tabIds: id,
    ...(same ? { groupId: same.id } : {}),
  });
  await chrome.tabGroups.update(groupId, { color: "cyan", title: "Teyrin" });
}

async function openTab() {
  const tab = await chrome.tabs.create({ active: false, url: "about:blank" });
  tabs.set(tab.id, "");
  remember();
  await group(tab.id).catch(() => undefined);
  await attach(tab.id);
  return { id: tab.id };
}

/** Lets go of every tab. They stay open for the owner. */
async function stop() {
  controlled = false;
  allowTabs = false;
  const held = [...attached];
  attached.clear();
  await Promise.all(
    held.map((id) =>
      chrome.debugger.detach({ tabId: id }).catch(() => undefined),
    ),
  );
  showState();
}

async function start() {
  await loaded;
  controlled = true;
  showState();
  const open = [];
  for (const [id, shared] of tabs) {
    try {
      await chrome.tabs.get(id);
      await attach(id);
      open.push({ id, ...(shared ? { shared } : {}) });
    } catch {
      tabs.delete(id);
    }
  }
  remember();
  // The one the owner handed over last is the one to work in.
  return open.reverse();
}

async function perform(message) {
  if (message.call === "start") return start();
  if (message.call === "stop") return stop();
  if (!controlled) throw new Error("Teyrin is not in control.");
  if (message.call === "allow_tabs") {
    allowTabs = message.allowed === true;
    return {};
  }
  if (message.call === "open_tab") return openTab();
  if (!tabs.has(message.tab)) throw new Error("That is not Teyrin's tab.");
  switch (message.call) {
    case "activate":
      await chrome.tabs.update(message.tab, { active: true });
      return {};
    case "close_tab":
      await chrome.tabs.remove(message.tab);
      return {};
    case "send":
      if (!ALLOWED.has(message.method)) {
        throw new Error("That is not something Teyrin may ask of a page.");
      }
      return chrome.debugger.sendCommand(
        { tabId: message.tab },
        message.method,
        message.params,
      );
  }
  throw new Error("Not understood.");
}

async function answer(message) {
  try {
    const result = await perform(message);
    send({ id: message.id, result: result ?? {}, type: "result" });
  } catch (error) {
    let text = String(error?.message ?? error);
    try {
      text = JSON.parse(text).message ?? text;
    } catch {
      // Plain text already.
    }
    send({ error: text, id: message.id, type: "result" });
  }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (controlled && tabs.has(source.tabId) && FORWARDED.has(method)) {
    send({ method, params, tab: source.tabId, type: "event" });
  }
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (!attached.delete(source.tabId)) return;
  if (reason === "canceled_by_user") {
    send({ type: "stopped" });
    void stop();
  }
});

// Says which tab really opened a new one; the tab itself only names whichever
// was in front, which may be the owner's.
chrome.webNavigation.onCreatedNavigationTarget.addListener(async (opened) => {
  if (!controlled || !allowTabs || !tabs.has(opened.sourceTabId)) return;
  const id = opened.tabId;
  tabs.set(id, "");
  remember();
  await group(id).catch(() => undefined);
  await attach(id);
  send({ tab: id, type: "tab_opened" });
});

chrome.tabs.onRemoved.addListener((id) => {
  if (!tabs.delete(id)) return;
  attached.delete(id);
  remember();
  send({ tab: id, type: "tab_closed" });
});

// The panel that opens from the toolbar button.
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.tab) return false;
  void (async () => {
    await loaded;
    if (message.type === "pair") {
      problem = "";
      await chrome.storage.local.set({ code: message.code });
      const before = socket;
      socket = undefined;
      ready = false;
      before?.close();
      await connect();
      for (let tries = 0; tries < 30 && !ready && !problem; tries += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!ready && !problem) {
        problem =
          "Teyrin did not answer. Check that it is open and set to use Your own Chrome.";
      }
    } else if (message.type === "share") {
      const { protocol } = new URL(message.url);
      if (/^https?:$/u.test(protocol)) {
        tabs.delete(message.tab);
        tabs.set(message.tab, message.url);
        remember();
      }
    } else if (message.type === "unshare") {
      tabs.delete(message.tab);
      remember();
      if (attached.delete(message.tab)) {
        await chrome.debugger
          .detach({ tabId: message.tab })
          .catch(() => undefined);
        send({ tab: message.tab, type: "tab_closed" });
      }
    } else if (message.type === "stop") {
      send({ type: "stopped" });
      await stop();
    } else if (!ready) {
      void connect();
    }
    const { code } = await chrome.storage.local.get("code");
    respond({
      controlled,
      paired: Boolean(code),
      problem,
      ready,
      shared: tabs.has(message.tab),
    });
  })();
  return true;
});

chrome.alarms.create("connect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => void connect());
chrome.runtime.onStartup.addListener(() => void connect());
chrome.runtime.onInstalled.addListener(() => void connect());
void connect();
