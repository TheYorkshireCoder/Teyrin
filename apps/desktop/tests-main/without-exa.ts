/**
 * The built-in web search tries Exa's free hosted search before DuckDuckGo.
 * Tests written for DuckDuckGo's behaviour wrap their fake fetch in this, so
 * Exa answers "unavailable" (and is not counted) and DuckDuckGo runs next.
 */
export function withoutExa(
  fetchImplementation: typeof fetch = fetch,
): typeof fetch {
  return async (input, init) => {
    const url =
      input instanceof Request
        ? input.url
        : input instanceof URL
          ? input.href
          : String(input);
    if (url.startsWith("https://mcp.exa.ai/")) {
      return new Response("", { status: 400 });
    }
    return fetchImplementation(input, init);
  };
}
