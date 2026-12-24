/** Main-owned intent policy. Chat is deliberately source-free by default. */
export type FounderChatIntent = "auto" | "chat" | "research" | "work";

export function sourcePolicyForChatIntent(
  intent: FounderChatIntent | undefined,
): "none" | "research" | "workspace" {
  if (intent === "chat") return "none";
  if (intent === "auto") return "none";
  if (intent === "research") return "research";
  return "workspace";
}
