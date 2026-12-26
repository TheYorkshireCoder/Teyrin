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
    document.execCommand("copy");
    area.remove();
  }
  const label = button.querySelector("[data-copy-label]");
  button.dataset.copied = "true";
  if (label) label.textContent = "Copied";
  window.clearTimeout(Number(button.dataset.copyTimer || "0"));
  button.dataset.copyTimer = String(
    window.setTimeout(() => {
      delete button.dataset.copied;
      if (label) label.textContent = "Copy";
    }, 1800),
  );
});
