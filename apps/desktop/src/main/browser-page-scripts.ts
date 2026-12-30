/**
 * Scripts Teyrin runs inside a page it controls.
 *
 * Every browser Teyrin can drive (its own Chrome window, the pane inside the
 * app and the owner's Chrome) uses these, so a page reads the same and risky
 * controls are recognised the same way in all of them. They return data only;
 * whatever they return is untrusted page content (Rule 2).
 */

/**
 * Finds the first match, in open shadow roots too. `frames` also looks inside
 * same-origin frames, for a driver that works on the page as a whole.
 */
function queryDeep(frames: boolean): string {
  return `const queryDeep = (root) => {
    if (!root || typeof root.querySelector !== "function") return null;
    const direct = root.querySelector(sel);
    if (direct) return direct;
    for (const node of Array.from(root.querySelectorAll("*"))) {
      if (node.shadowRoot) {
        const found = queryDeep(node.shadowRoot);
        if (found) return found;
      }${
        frames
          ? `
      if (node.tagName === "IFRAME" || node.tagName === "FRAME") {
        let inner = null;
        try { inner = node.contentDocument; } catch {}
        const found = inner && queryDeep(inner);
        if (found) return found;
      }`
          : ""
      }
    }
    return null;
  };`;
}

/** Runs `body` with `el` bound to the first match. */
export function onElementScript(
  selector: string,
  body: string,
  frames = false,
): string {
  return `((sel) => {
  ${queryDeep(frames)}
  const el = queryDeep(document);
  ${body}
})(${JSON.stringify(selector)})`;
}

export function elementExistsScript(selector: string, frames = false): string {
  return onElementScript(selector, "return Boolean(el);", frames);
}

/**
 * The page's text and numbered controls. `keepFrom` carries on numbering an
 * earlier snapshot instead of retiring its references.
 */
export function pageSnapshotScript(nonce: string, keepFrom?: number): string {
  return `((snapNonce, keepRefs) => {
  const INTERACTIVE = "a[href], button, input, textarea, select, summary, [contenteditable='true'], [role='button'], [role='link'], [role='tab'], [role='menuitem'], [role='checkbox'], [role='option']";
  const clearRefsDeep = (root) => {
    if (!root || typeof root.querySelectorAll !== "function") return;
    for (const old of Array.from(root.querySelectorAll("[data-teyrin-ref]"))) {
      old.removeAttribute("data-teyrin-ref");
    }
    for (const el of Array.from(root.querySelectorAll("*"))) {
      if (el.shadowRoot) clearRefsDeep(el.shadowRoot);
      if (el.tagName && el.tagName.toLowerCase() === "iframe") {
        try {
          const doc = el.contentDocument || (el.contentWindow && el.contentWindow.document);
          if (doc) clearRefsDeep(doc);
        } catch {}
      }
    }
  };
  if (!keepRefs) clearRefsDeep(document);

  const visible = (el) => {
    if (el.type === "hidden") return false;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    const style = win.getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none";
  };

  const elements = [];
  const uninspectableAreas = [];
  const textChunks = [];
  if (document.body && document.body.innerText) {
    textChunks.push(document.body.innerText);
  }
  let index = 1;
    // Refs handed out before an action stay good after it, so several steps
    // planned together still land. New controls are numbered after them.
    let nextRef = keepRefs || 1;
    const seenRefs = new Set();
  let iframeCounter = 0;

  const walkRoot = (root, framePath, inShadowDom, shadowHost) => {
    if (!root || typeof root.querySelectorAll !== "function") return;
    const all = Array.from(root.querySelectorAll("*"));
    for (const el of all) {
      if (elements.length < 120 && typeof el.matches === "function" && el.matches(INTERACTIVE) && visible(el)) {
        const tag = el.tagName.toLowerCase();
        const name = el.getAttribute("name");
        const ariaLabel = el.getAttribute("aria-label");
        const type = el.getAttribute("type");
        const role = el.getAttribute("role");
        const href = el.getAttribute("href");
        const isSelect = tag === "select";
        const optionLabels = isSelect
          ? Array.from(el.options).slice(0, 40).map((option) => (option.label || option.text || option.value || "").trim().slice(0, 60))
          : [];
        const selectedLabel = isSelect && el.selectedIndex >= 0 && el.options[el.selectedIndex]
          ? (el.options[el.selectedIndex].label || el.options[el.selectedIndex].text || "").trim().slice(0, 60)
          : "";
        // A dropdown inside its own label would add every choice to the name.
        const labelText = (labelEl) => {
          const copy = labelEl.cloneNode(true);
          for (const inner of Array.from(copy.querySelectorAll("select, textarea, script, style"))) inner.remove();
          return copy.textContent || "";
        };
        const fieldLabel = el.labels && el.labels.length > 0
          ? labelText(el.labels[0]).replace(/\\s+/g, " ").trim().slice(0, 80)
          : "";
        const ticked = type === "checkbox" || type === "radio";
        const isField = tag === "textarea" || (tag === "input" && !ticked && !/^(button|submit|reset|image|file|range|color)$/i.test(type || ""));
        const typed = isField ? String(el.value || "") : "";
        const secret = isField && (/^password$/i.test(type || "") || /^(cc-|one-time-code|current-password|new-password)/i.test(el.getAttribute("autocomplete") || ""));
        const textVal = isSelect
          ? selectedLabel
          : isField
          ? (el.getAttribute("placeholder") || ariaLabel || "").trim().slice(0, 120)
          : ticked
          ? (ariaLabel || (fieldLabel ? "" : el.getAttribute("value")) || "").trim().slice(0, 120)
          : (el.innerText || el.getAttribute("value") || el.getAttribute("placeholder") || ariaLabel || "").trim().slice(0, 120);
        const priorRef = keepRefs ? el.getAttribute("data-teyrin-ref") : null;
                      const ref = priorRef && priorRef.startsWith(snapNonce + "-") && !seenRefs.has(priorRef)
                        ? priorRef
                        : snapNonce + "-" + nextRef++;
                      seenRefs.add(ref);
        el.setAttribute("data-teyrin-ref", ref);
        const id = el.id;
        const selector = framePath === "main" && !inShadowDom && id && typeof CSS !== "undefined" && CSS.escape && document.querySelectorAll("#" + CSS.escape(id)).length === 1
          ? "#" + CSS.escape(id)
          : '[data-teyrin-ref="' + ref + '"]';
        const form = el.closest ? el.closest("form") : null;
        const formAction = form ? (form.getAttribute("action") || undefined) : undefined;
        elements.push({
          index: index++,
          tag,
          selector,
          text: textVal,
          ...(framePath !== "main" ? { framePath } : {}),
          ...(inShadowDom ? { inShadowDom: true, ...(shadowHost ? { shadowHost } : {}) } : {}),
          ...(role ? { role } : {}),
          ...(type ? { type } : {}),
          ...(href ? { href } : {}),
          ...(name ? { name } : {}),
          ...(ariaLabel ? { ariaLabel } : {}),
          ...(formAction ? { formAction } : {}),
          ...(fieldLabel && fieldLabel !== textVal ? { label: fieldLabel } : {}),
          ...(isSelect ? { options: optionLabels, selected: selectedLabel } : {}),
          ...((isField || isSelect || ticked) && form ? { form: Array.from(el.ownerDocument.forms).indexOf(form) + 1 } : {}),
          ...(isField ? { filled: typed !== "", ...(typed && !secret ? { value: typed.slice(0, 200) } : {}) } : {}),
                        ...((type === "checkbox" || type === "radio") && el.checked ? { checked: true } : {}),
                        ...(el.disabled ? { disabled: true } : {}),
        });
      }
      if (el.shadowRoot) {
        const hostDesc = el.tagName.toLowerCase() + (el.id ? "#" + el.id : "");
        walkRoot(el.shadowRoot, framePath, true, hostDesc);
      }
      if (el.tagName && el.tagName.toLowerCase() === "iframe") {
        iframeCounter += 1;
        const frameLabel = el.id
          ? "iframe#" + el.id
          : el.getAttribute("name")
            ? "iframe[name=" + el.getAttribute("name") + "]"
            : "iframe[" + iframeCounter + "]";
        const nextPath = framePath === "main" ? frameLabel : framePath + ">" + frameLabel;
        let childDoc = null;
        try {
          childDoc = el.contentDocument || (el.contentWindow && el.contentWindow.document) || null;
        } catch {
          childDoc = null;
        }
        if (!childDoc || !childDoc.documentElement) {
          const src = (el.getAttribute("src") || el.getAttribute("title") || "embedded frame").slice(0, 120);
          uninspectableAreas.push("Cross-origin or sandboxed iframe (" + src + ") cannot be inspected.");
        } else {
          try {
            if (childDoc.body && childDoc.body.innerText) {
              textChunks.push(childDoc.body.innerText);
            }
          } catch {}
          walkRoot(childDoc, nextPath, false, undefined);
        }
      }
    }
  };

  walkRoot(document, "main", false, undefined);
  const text = textChunks.join("\\n").slice(0, 20000);
  return { text, elements, uninspectableAreas, nextRef };
  })(${JSON.stringify(nonce)}, ${keepFrom ?? 0})`;
}

/** What a control is, so its risk is judged before it is used. */
export function inspectElementScript(selector: string, frames = false): string {
  return onElementScript(
    selector,
    `if (!el) return undefined;
  const tag = el.tagName.toLowerCase();
  const form = tag === "form" ? el : el.closest ? el.closest("form") : null;
  const cardField = 'input[autocomplete^="cc-"],input[name*="cardnumber" i],input[name*="card_number" i],input[id*="cardnumber" i],input[id*="card-number" i],input[name*="cvc" i],input[name*="cvv" i]';
  const walletFrame = 'iframe[src*="stripe.com"],iframe[src*="paypal.com"],iframe[src*="adyen.com"],iframe[src*="braintree"],iframe[src*="squareup.com"],iframe[src*="klarna"],iframe[src*="checkout.com"]';
  const paymentContext = [document, el.ownerDocument].some((doc) => doc.querySelector(cardField) || doc.querySelector(walletFrame));
  // A form that only looks something up: one search box, sent as a plain GET,
  // with nothing private in it.
  const method = form ? (form.getAttribute("method") || "get").toLowerCase() : "";
  const searchForm = Boolean(form) && method === "get" &&
    !form.querySelector('textarea,input[type="password"],input[type="email"],input[type="tel"],input[type="file"]') &&
    (form.getAttribute("role") === "search" || Boolean(form.querySelector('input[type="search"],input[role="searchbox"],input[name="q" i],input[name="query" i],input[name="search" i]')));
  const type = (el.getAttribute("type") || "").toLowerCase();
  let label = "";
  if (el.labels && el.labels.length > 0) {
    const copy = el.labels[0].cloneNode(true);
    for (const inner of Array.from(copy.querySelectorAll("select, textarea, script, style"))) inner.remove();
    label = (copy.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 80);
  }
  return {
    paymentContext,
    ...(label ? { label } : {}),
    ...(tag === "input" && (type === "checkbox" || type === "radio") ? { checked: el.checked } : {}),
    ...(form ? { inForm: true } : {}),
    ...(searchForm ? { searchForm: true } : {}),
    tag,
    type: el.getAttribute("type") || undefined,
    role: el.getAttribute("role") || undefined,
    name: el.getAttribute("name") || undefined,
    ariaLabel: el.getAttribute("aria-label") || undefined,
    href: el.getAttribute("href") || undefined,
    text: (el.innerText || el.getAttribute("value") || "").trim().slice(0, 120) || undefined,
    formAction: form ? (form.getAttribute("action") || undefined) : undefined,
  };`,
    frames,
  );
}

/** A dropdown's choices, or null when the element is not a dropdown. */
export function dropdownOptionsScript(selector: string): string {
  return onElementScript(
    selector,
    `if (!el || el.tagName.toLowerCase() !== "select") return null;
  return {
    options: Array.from(el.options).map((option) => ({
      label: (option.label || option.text || "").trim(),
      value: option.value,
    })),
  };`,
  );
}

/** Submits a form element; false means the element is not a form. */
export function submitFormScript(selector: string, frames = false): string {
  return onElementScript(
    selector,
    `if (!el || el.tagName.toLowerCase() !== "form") return false;
  if (typeof el.requestSubmit === "function") el.requestSubmit();
  else el.submit();
  return true;`,
    frames,
  );
}

/** Resolves once the page has stopped changing, or after `capMs`. */
export function pageQuietScript(quietMs: number, capMs: number): string {
  return `new Promise((resolve) => {
  let timer = setTimeout(finish, ${quietMs});
  const cap = setTimeout(finish, ${capMs});
  const observer = new MutationObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(finish, ${quietMs});
  });
  function finish() {
    observer.disconnect();
    clearTimeout(timer);
    clearTimeout(cap);
    resolve(true);
  }
  observer.observe(document, { attributes: true, characterData: true, childList: true, subtree: true });
})`;
}

/** Scrolls the page, or the scrolling box around `selector`. */
export function scrollScript(
  direction: "down" | "up",
  amount: number,
  selector?: string,
  frames = false,
): string {
  const distance = `(${direction === "down" ? 1 : -1}) * ${amount}`;
  const report = `const room = box.scrollHeight - box.clientHeight;
  return room <= 0 ? "nothing to scroll" : Math.round((box.scrollTop / room) * 100) + "% of the way down";`;
  if (!selector) {
    return `(() => {
  const box = document.scrollingElement || document.documentElement;
  box.scrollBy({ behavior: "instant", top: ${distance} * box.clientHeight });
  ${report}
})()`;
  }
  return onElementScript(
    selector,
    `if (!el) return undefined;
  let box = el;
  while (box && box.scrollHeight <= box.clientHeight + 1) box = box.parentElement;
  box = box || document.scrollingElement;
  box.scrollBy({ behavior: "instant", top: ${distance} * box.clientHeight });
  ${report}`,
    frames,
  );
}

/** Whether the page now shows `text` or has `selector`. */
export function waitConditionScript(
  wanted: { readonly selector?: string; readonly text?: string },
  frames = false,
): string {
  if (wanted.selector) return elementExistsScript(wanted.selector, frames);
  return `((wanted) => Boolean(document.body) && document.body.innerText.toLowerCase().includes(wanted))(${JSON.stringify((wanted.text ?? "").toLowerCase())})`;
}

/**
 * Where to click an element, in page coordinates: waits until it is there,
 * still, enabled and not covered, as a person would. Resolves to a point or
 * to the reason there is none.
 */
export function clickPointScript(selector: string, waitMs = 5_000): string {
  return `(async (sel) => {
  ${queryDeep(true)}
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const started = Date.now();
  const deadline = started + ${waitMs};
  let reason = "missing";
  let last = "";
  let coveredAt = 0;
  for (;;) {
    const el = queryDeep(document);
    if (el) {
      el.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
      const boxes = Array.from(el.getClientRects()).filter((box) => box.width > 0 && box.height > 0);
      const box = boxes[0];
      if (!box) reason = "hidden";
      else if (el.disabled) reason = "disabled";
      else {
        const x = box.left + box.width / 2;
        const y = box.top + box.height / 2;
        const at = x + "," + y;
        if (at !== last) {
          last = at;
          await pause(30);
          continue;
        }
        const root = el.getRootNode();
        const hit = (root.elementFromPoint ? root : el.ownerDocument).elementFromPoint(x, y);
        const within = (node, ancestor) => {
          for (let up = node; up; up = up.parentNode || up.host) if (up === ancestor) return true;
          return false;
        };
        const label = hit && hit.closest ? hit.closest("label") : null;
        if (hit && (within(hit, el) || within(el, hit) || (label && label.control === el))) {
          let left = x;
          let top = y;
          for (let win = el.ownerDocument.defaultView; win && win !== window; win = win.parent) {
            const frame = win.frameElement;
            const outer = frame.getBoundingClientRect();
            left += outer.left + frame.clientLeft;
            top += outer.top + frame.clientTop;
          }
          return { x: left, y: top };
        }
        reason = "covered";
        coveredAt = coveredAt || Date.now();
        if (Date.now() - coveredAt > 1500) return { reason };
      }
    }
    // Nothing like it on a page that has finished loading: say so soon, so the
    // right one can be found.
    const gone =
      reason === "missing" &&
      document.readyState === "complete" &&
      Date.now() > started + 1500;
    if (gone || Date.now() > deadline) return { reason };
    await pause(50);
  }
})(${JSON.stringify(selector)})`;
}

/** Presses a control directly, for one that sits behind a banner. */
export function pressElementScript(selector: string): string {
  return onElementScript(
    selector,
    `if (!el) return "missing";
  if (el.disabled) return "disabled";
  el.click();
  return "pressed";`,
    true,
  );
}

/**
 * Gets a field ready for text: focused, with what it holds selected so typing
 * replaces it. Pickers such as a date take their value whole.
 */
export function prepareFieldScript(
  selector: string,
  text: string,
  clear: boolean,
): string {
  return onElementScript(
    selector,
    `if (!el) return "missing";
  if (el.disabled || el.readOnly) return "disabled";
  const announce = () => {
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  };
  const text = ${JSON.stringify(text)};
  const tag = el.tagName.toLowerCase();
  if (tag === "select") {
    const wanted = text.trim().toLowerCase();
    const options = Array.from(el.options);
    const match = options.find((option) => (option.label || option.text || "").trim().toLowerCase() === wanted)
      || options.find((option) => option.value.toLowerCase() === wanted);
    if (!match) return { options: options.slice(0, 20).map((option) => (option.label || option.text || option.value).trim()) };
    el.focus();
    el.value = match.value;
    announce();
    return "done";
  }
  const type = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "";
  if (/^(?:date|time|datetime-local|month|week|color|range)$/.test(type)) {
    el.focus();
    el.value = text;
    if (el.value !== text) return "rejected";
    announce();
    return "done";
  }
  if (tag !== "input" && tag !== "textarea" && !el.isContentEditable) return "not_field";
  if (/^(?:button|checkbox|file|image|radio|reset|submit)$/.test(type)) return "not_field";
  el.scrollIntoView({ behavior: "instant", block: "center" });
  el.focus();
  if (el.isContentEditable) {
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(el);
    if (!${clear}) range.collapse(false);
    const selection = el.ownerDocument.defaultView.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  } else if (${clear}) el.select();
  else {
    try { el.setSelectionRange(el.value.length, el.value.length); } catch {}
  }
  return "ready";`,
    true,
  );
}

/** Whether clicking this opens another tab. */
export function opensTabScript(selector: string): string {
  return onElementScript(
    selector,
    `const link = el && el.closest ? el.closest("a[href][target], area[href][target]") : null;
  return Boolean(link) && !/^_(?:self|parent|top)$/iu.test(link.target);`,
  );
}

export function focusScript(selector: string): string {
  return onElementScript(
    selector,
    "if (!el) return false; el.focus(); return true;",
    true,
  );
}

/**
 * Lets the owner click an element to talk about it. Resolves to a selector,
 * or null after Escape or half a minute.
 */
export const PICK_ELEMENT_SCRIPT = `new Promise(resolve => {
  const controller = new AbortController();
  const sheet = document.createElement('style');
  sheet.textContent = '* { cursor: crosshair !important; } :hover { outline: 1px solid #34a6d5 !important; }';
  document.documentElement.append(sheet);
  function finish(value) {
    clearTimeout(timer);
    controller.abort();
    sheet.remove();
    resolve(value);
  }
  const timer = setTimeout(() => finish(null), 30000);
  const options = { capture: true, signal: controller.signal };
  window.addEventListener('keydown', event => {
    if (event.isTrusted && event.key === 'Escape') finish(null);
  }, options);
  window.addEventListener('click', event => {
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const segments = [];
    for (let element = event.target; element && segments.length < 5; element = element.parentElement) {
      if (element.id && element.id.length <= 96) {
        segments.unshift('#' + CSS.escape(element.id));
        break;
      }
      let index = 1;
      for (let sibling = element.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
        if (sibling.localName === element.localName) index++;
      }
      segments.unshift(CSS.escape(element.localName) + ':nth-of-type(' + index + ')');
    }
    finish(segments.join(' > '));
  }, options);
})`;
