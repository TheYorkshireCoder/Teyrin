/* global document, navigator, window, crypto, TextEncoder */
// Does one passkey give the same secret on every device it is used on?
// The planned sign-in only works if it does. Nothing here is sent anywhere,
// and the code shown can't be turned back into the secret.

const SALT_NAME = "teyrin-passkey-test-v1";
const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const text = new TextEncoder();
const element = (id) => document.getElementById(id);

async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

/** Eight letters that are the same only if the secret is the same. */
async function shortCode(label, bytes) {
  const name = text.encode(`${label}\n`);
  const joined = new Uint8Array(name.length + bytes.byteLength);
  joined.set(name);
  joined.set(new Uint8Array(bytes), name.length);
  const letters = [...(await sha256(joined)).slice(0, 8)].map(
    (byte) => LETTERS[byte % LETTERS.length],
  );
  return `${letters.slice(0, 4).join("")}-${letters.slice(4).join("")}`;
}

async function secretRequest() {
  return { prf: { eval: { first: await sha256(text.encode(SALT_NAME)) } } };
}

async function makePasskey() {
  return navigator.credentials.create({
    publicKey: {
      authenticatorSelection: {
        residentKey: "required",
        userVerification: "required",
      },
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      extensions: await secretRequest(),
      pubKeyCredParams: [
        { alg: -7, type: "public-key" },
        { alg: -257, type: "public-key" },
      ],
      rp: { id: window.location.hostname, name: "Teyrin" },
      user: {
        displayName: "Teyrin passkey test",
        id: crypto.getRandomValues(new Uint8Array(16)),
        name: "Teyrin passkey test",
      },
    },
  });
}

async function usePasskey() {
  return navigator.credentials.get({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      extensions: await secretRequest(),
      rpId: window.location.hostname,
      userVerification: "required",
    },
  });
}

function say(message) {
  element("message").textContent = message;
}

async function show(credential, justMade) {
  const secret = credential.getClientExtensionResults().prf?.results?.first;
  if (!secret) {
    say(
      justMade
        ? "Passkey made. Now press “Use my passkey” to see its code."
        : "This passkey signed in but gave no secret, so it could not unlock chats on this device. Please note which phone, computer and browser this is.",
    );
    return;
  }
  element("code").textContent = await shortCode("secret", secret);
  element("passkey").textContent = await shortCode("passkey", credential.rawId);
  element("from").textContent =
    credential.authenticatorAttachment === "cross-platform"
      ? "Another device, such as your phone"
      : "This device";
  element("result").hidden = false;
  say("It works here. Compare the two codes with your other device.");
}

function explain(error) {
  if (error?.name === "NotAllowedError")
    return "Nothing was used. It was cancelled, took too long, or no test passkey was found.";
  return `It did not work here (${error?.name ?? "unknown"}). Please note which phone, computer and browser this is.`;
}

function onPress(id, action, justMade) {
  element(id).addEventListener("click", async () => {
    const buttons = [element("make"), element("use")];
    for (const button of buttons) button.disabled = true;
    element("result").hidden = true;
    say("Follow the steps your device shows.");
    try {
      await show(await action(), justMade);
    } catch (error) {
      say(explain(error));
    } finally {
      for (const button of buttons) button.disabled = false;
    }
  });
}

if (window.PublicKeyCredential) {
  onPress("make", makePasskey, true);
  onPress("use", usePasskey, false);
} else {
  element("make").disabled = true;
  element("use").disabled = true;
  say("This browser can't use passkeys.");
}
