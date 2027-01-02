/* global document, navigator, window, Element, HTMLButtonElement */
// Progressive enhancement for one-click copy buttons on terminal install bars.
document.addEventListener("click", async (event) => {
  if (!(event.target instanceof Element)) return;
  const button = event.target.closest("[data-copy-command]");
  if (!(button instanceof HTMLButtonElement)) return;
  const text = button.getAttribute("data-copy-command");
  if (!text) return;
  let copied = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {
    copied = false;
  }
  if (!copied) {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    try {
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    } finally {
      area.remove();
      button.focus();
    }
  }
  const label = button.querySelector("[data-copy-label]");
  if (copied) button.dataset.copied = "true";
  else delete button.dataset.copied;
  if (label) label.textContent = copied ? "Copied" : "Copy manually";
  if (!copied) {
    const code = button.parentElement?.querySelector("code");
    if (code) {
      const range = document.createRange();
      range.selectNodeContents(code);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
  }
  window.clearTimeout(Number(button.dataset.copyTimer || "0"));
  button.dataset.copyTimer = String(
    window.setTimeout(() => {
      delete button.dataset.copied;
      if (label) label.textContent = "Copy";
    }, 1800),
  );
});
