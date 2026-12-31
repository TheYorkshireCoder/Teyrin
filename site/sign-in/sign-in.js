/* global atob, btoa, crypto, document, fetch, history, location, navigator, TextEncoder, URLSearchParams, window */
// Signs in to a Teyrin plan with a passkey, or adds one.
//
// The passkey gives a secret that unlocks the person's synced chats. It is
// sealed here to a key only the app that opened this page holds, so neither
// Teyrin's server nor anybody watching can read it. The answer goes back to
// this device alone, which is why a link sent by somebody else gives them
// nothing.

const PLANS = document.querySelector('meta[name="teyrin-plans"]').content;
const text = new TextEncoder();
const element = (id) => document.getElementById(id);

function toText(bytes) {
  let raw = "";
  for (const byte of new Uint8Array(bytes)) raw += String.fromCharCode(byte);
  return btoa(raw)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

function toBytes(value) {
  const raw = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(raw, (letter) => letter.charCodeAt(0));
}

/** What the app put after the # in the address, which no server is sent. */
function readRequest() {
  const given = new URLSearchParams(location.hash.slice(1));
  // Not left in the address bar or the browser's history.
  history.replaceState(null, "", location.pathname);
  const id = given.get("id") ?? "";
  const key = given.get("key") ?? "";
  const to = given.get("to") ?? "";
  const port = Number(to);
  const isPort = /^\d{4,5}$/u.test(to) && port >= 1024 && port <= 65535;
  if (!/^[\w-]{43}$/u.test(id) || !/^[\w-]{87}$/u.test(key)) return undefined;
  if (!isPort && to !== "app") return undefined;
  return {
    id,
    key: toBytes(key),
    // This computer, or the Teyrin app on this phone. Never another address.
    returnTo: isPort ? `http://127.0.0.1:${port}/passkey` : "teyrin://passkey",
  };
}

async function ask(action, body) {
  let answer;
  try {
    answer = await fetch(`${PLANS}/v1/passkeys/page/${action}`, {
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
  } catch {
    throw new Error(
      "Teyrin could not be reached. Check your connection and try again.",
    );
  }
  const said = await answer.json().catch(() => ({}));
  if (!answer.ok) {
    const error = new Error(
      said.error?.message ?? "Something went wrong. Try again.",
    );
    error.isOver = answer.status === 410;
    throw error;
  }
  return said;
}

async function secretRequest() {
  const first = await crypto.subtle.digest(
    "SHA-256",
    text.encode("teyrin-passkey-v1"),
  );
  return { prf: { eval: { first } } };
}

function secretOf(credential) {
  return credential.getClientExtensionResults().prf?.results?.first;
}

/** For the app's eyes only: P-256 key agreement, then AES-256-GCM. */
async function seal(secret, request) {
  const curve = { name: "ECDH", namedCurve: "P-256" };
  const once = await crypto.subtle.generateKey(curve, false, ["deriveBits"]);
  const shared = await crypto.subtle.deriveBits(
    {
      name: "ECDH",
      public: await crypto.subtle.importKey(
        "raw",
        request.key,
        curve,
        false,
        [],
      ),
    },
    once.privateKey,
    256,
  );
  const key = await crypto.subtle.deriveKey(
    {
      hash: "SHA-256",
      info: text.encode(`teyrin-passkey-handoff-v1\n${request.id}`),
      name: "HKDF",
      salt: new Uint8Array(32),
    },
    await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]),
    { length: 256, name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const locked = await crypto.subtle.encrypt(
    { iv, name: "AES-GCM" },
    key,
    secret,
  );
  const mine = await crypto.subtle.exportKey("raw", once.publicKey);
  const whole = new Uint8Array(65 + 12 + locked.byteLength);
  whole.set(new Uint8Array(mine));
  whole.set(iv, 65);
  whole.set(new Uint8Array(locked), 77);
  return toText(whole);
}

async function useExisting(request, options) {
  const credential = await navigator.credentials.get({
    publicKey: {
      challenge: toBytes(options.challenge),
      extensions: await secretRequest(),
      rpId: options.rpId,
      userVerification: "required",
    },
  });
  const secret = secretOf(credential);
  return ask("finish", {
    authenticatorData: toText(credential.response.authenticatorData),
    clientDataJSON: toText(credential.response.clientDataJSON),
    credentialId: toText(credential.rawId),
    id: request.id,
    ...(secret ? { sealedSecret: await seal(secret, request) } : {}),
    signature: toText(credential.response.signature),
  });
}

async function makeNew(options) {
  return navigator.credentials.create({
    publicKey: {
      authenticatorSelection: {
        residentKey: "required",
        userVerification: "required",
      },
      challenge: toBytes(options.challenge),
      excludeCredentials: options.exclude.map((id) => ({
        id: toBytes(id),
        type: "public-key",
      })),
      extensions: await secretRequest(),
      pubKeyCredParams: [
        { alg: -7, type: "public-key" },
        { alg: -257, type: "public-key" },
      ],
      rp: { id: options.rpId, name: "Teyrin" },
      user: {
        displayName: "Teyrin",
        id: toBytes(options.userId),
        name: "Teyrin",
      },
    },
  });
}

/** Some devices give the secret only when a passkey is used, not when made. */
async function secretFromUsing(made, options) {
  const credential = await navigator.credentials.get({
    publicKey: {
      allowCredentials: [{ id: made.rawId, type: "public-key" }],
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      extensions: await secretRequest(),
      rpId: options.rpId,
      userVerification: "required",
    },
  });
  return secretOf(credential);
}

async function finishNew(made, secret, request) {
  return ask("finish", {
    authenticatorData: toText(made.response.getAuthenticatorData()),
    clientDataJSON: toText(made.response.clientDataJSON),
    credentialId: toText(made.rawId),
    id: request.id,
    publicKey: toText(made.response.getPublicKey()),
    sealedSecret: await seal(secret, request),
  });
}

function say(message) {
  element("message").textContent = message;
}

function explain(error) {
  if (error?.name === "NotAllowedError")
    return "Nothing was used. It was cancelled or took too long. You can try again.";
  if (error?.name === "InvalidStateError")
    return "You already have a Teyrin passkey here, so there is nothing to add. You can close this page.";
  if (error instanceof window.DOMException)
    return "This browser could not use a passkey. Try another browser.";
  return error?.message || "Something went wrong. Try again.";
}

function done(code, request) {
  const address = `${request.returnTo}?${new URLSearchParams({ code, state: request.id })}`;
  element("title").textContent = "All done";
  element("about").textContent = "You can go back to Teyrin now.";
  element("care").hidden = true;
  element("go").hidden = true;
  element("back").href = address;
  element("back").hidden = false;
  say("");
  location.assign(address);
}

const LABELS = { add: "Add a passkey", use: "Continue with a passkey" };

async function start() {
  const request = readRequest();
  if (!request) return;
  if (!window.PublicKeyCredential) {
    say("This browser can't use passkeys. Try another browser.");
    return;
  }
  const options = await ask("options", { id: request.id });
  const adding = options.purpose === "add";
  let made;
  element("title").textContent = adding ? "Add a passkey" : "Sign in to Teyrin";
  element("about").textContent = adding
    ? "It signs you in to Teyrin on your other devices and unlocks your synced chats there. Nobody else can open them, and neither can Teyrin."
    : "This puts your plan and your synced chats on this device.";
  element("care").hidden = false;
  const button = element("go");
  button.textContent = LABELS[options.purpose];
  button.hidden = false;
  button.addEventListener("click", async () => {
    button.disabled = true;
    say("Follow the steps your device shows.");
    try {
      if (!adding) {
        done((await useExisting(request, options)).code, request);
        return;
      }
      let secret;
      if (made) {
        secret = await secretFromUsing(made, options);
      } else {
        made = await makeNew(options);
        secret = secretOf(made);
        if (!secret && made.getClientExtensionResults().prf?.enabled) {
          button.textContent = "Finish";
          say("Passkey made. Use it once to finish.");
          return;
        }
      }
      if (!secret) {
        button.hidden = true;
        say(
          "This passkey can sign in but can't unlock your chats, so it was not added. Delete it from your passwords app, then try again and save it in Google Password Manager, Apple Passwords or 1Password.",
        );
        return;
      }
      done((await finishNew(made, secret, request)).code, request);
    } catch (error) {
      say(explain(error));
      if (error?.isOver) button.hidden = true;
    } finally {
      button.disabled = false;
    }
  });
}

start().catch((error) => say(explain(error)));
// Asked for again while this page was still open: begin afresh.
window.addEventListener("hashchange", () => location.reload());
