import { memo } from "react";
import type { ReactNode } from "react";

function readPrompt(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw.trim()) as Record<string, unknown> | null;
    if (typeof parsed?.["fileName"] !== "string") return null;
    const prompt = parsed["prompt"];
    return typeof prompt === "string" ? prompt.trim().slice(0, 400) : "";
  } catch {
    return null;
  }
}

/** Stands in for a picture made on a phone, which stays on that phone. */
export const MadePictureCard = memo(function MadePictureCard({
  closed,
  code,
}: {
  readonly closed: boolean;
  readonly code: string;
}): ReactNode {
  const prompt = closed ? readPrompt(code) : null;
  if (prompt === null) return null;
  return (
    <section className="made-picture" aria-label="Picture made on a phone">
      <p className="made-picture__title">
        This picture is on the phone that made it
      </p>
      {prompt ? <p className="made-picture__prompt">{prompt}</p> : null}
    </section>
  );
});
