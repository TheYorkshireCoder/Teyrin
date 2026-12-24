import { ipcRenderer } from "electron";

window.addEventListener("DOMContentLoaded", () => {
  const form = document.querySelector<HTMLFormElement>("#secure-key-form");
  const input = document.querySelector<HTMLInputElement>("#secure-key-input");
  const submit =
    document.querySelector<HTMLButtonElement>("#secure-key-submit");
  const status = document.querySelector<HTMLElement>("#status");
  const confirm = document.querySelector<HTMLInputElement>(
    "#secure-key-confirm",
  );
  if (!form || !input || !submit || !status) return;

  input.focus();
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!input.value) return;
    if (confirm && confirm.value !== input.value) {
      status.textContent = "The two entries do not match.";
      confirm.value = "";
      confirm.focus();
      return;
    }
    submit.disabled = true;
    status.textContent = "Saving in encrypted secure storage…";
    try {
      await ipcRenderer.invoke("teyrin:secure-key-entry:submit", input.value);
      input.value = "";
      if (confirm) confirm.value = "";
    } catch (error) {
      input.value = "";
      if (confirm) confirm.value = "";
      status.textContent =
        error instanceof Error ? error.message : "The key could not be saved.";
      submit.disabled = false;
      input.focus();
    }
  });
});
