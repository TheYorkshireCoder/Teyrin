import type { MenuItemConstructorOptions } from "electron";

export interface RendererContextMenuInput {
  readonly editable: boolean;
  readonly linkUrl: string;
  readonly selectionText: string;
}

/**
 * Produces the deliberately small production context menu.  Renderer supplied
 * link metadata is treated as untrusted and is revalidated here, in main,
 * immediately before an external browser can be opened.
 */
export function buildSafeContextMenuTemplate(
  input: RendererContextMenuInput,
  openExternal: (url: string) => void,
): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = [];
  if (input.editable) {
    items.push({ role: "cut" }, { role: "copy" }, { role: "paste" });
  } else if (input.selectionText.trim()) {
    items.push({ role: "copy" });
  }
  if (input.editable || input.selectionText.trim()) {
    items.push({ type: "separator" }, { role: "selectAll" });
  }

  const linkUrl = normaliseSafeExternalUrl(input.linkUrl);
  if (linkUrl) {
    if (items.length) items.push({ type: "separator" });
    items.push({
      click: () => openExternal(linkUrl),
      label: "Open link in browser",
    });
  }
  return items;
}

export function normaliseSafeExternalUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      isPrivateHostname(url.hostname)
    ) {
      return undefined;
    }
    return url.toString();
  } catch {
    return undefined;
  }
}

function isPrivateHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::1" ||
    host.startsWith("fe80:") ||
    host.startsWith("fc") ||
    host.startsWith("fd")
  ) {
    return true;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const octets = ipv4.slice(1).map(Number);
  return (
    octets.some((octet) => octet > 255) ||
    octets[0] === 10 ||
    octets[0] === 127 ||
    octets[0] === 0 ||
    (octets[0] === 169 && octets[1] === 254) ||
    (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
    (octets[0] === 192 && octets[1] === 168)
  );
}
