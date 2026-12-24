import type { SVGProps } from "react";

export type BrandLogoKey =
  | "airtable"
  | "asana"
  | "cloudflare"
  | "confluence"
  | "context7"
  | "discord"
  | "email"
  | "figma"
  | "github"
  | "gmail"
  | "google"
  | "google_calendar"
  | "google_drive"
  | "hubspot"
  | "icloud"
  | "intercom"
  | "jira"
  | "linear"
  | "mcp"
  | "microsoft"
  | "netlify"
  | "notion"
  | "outlook"
  | "paypal"
  | "postgres"
  | "salesforce"
  | "sentry"
  | "slack"
  | "spotify"
  | "stripe"
  | "supabase"
  | "teyrin"
  | "todoist"
  | "vercel";

const KNOWN_KEYS: ReadonlySet<string> = new Set<BrandLogoKey>([
  "airtable",
  "asana",
  "cloudflare",
  "confluence",
  "context7",
  "discord",
  "email",
  "figma",
  "github",
  "gmail",
  "google",
  "google_calendar",
  "google_drive",
  "hubspot",
  "icloud",
  "intercom",
  "jira",
  "linear",
  "mcp",
  "microsoft",
  "netlify",
  "notion",
  "outlook",
  "paypal",
  "postgres",
  "salesforce",
  "sentry",
  "slack",
  "spotify",
  "stripe",
  "supabase",
  "teyrin",
  "todoist",
  "vercel",
]);

export interface TeyrinRibbonMarkProps {
  readonly className?: string;
  readonly size?: number;
}

/** Teyrin's signature layered blue ribbon T mark (strictly CSS-tokenized). */
export function TeyrinRibbonMark({
  className,
  size = 44,
}: TeyrinRibbonMarkProps) {
  return (
    <svg
      aria-hidden="true"
      className={
        className ? `teyrin-ribbon-mark ${className}` : "teyrin-ribbon-mark"
      }
      data-brand-logo="teyrin"
      fill="none"
      height={size}
      viewBox="0 0 48 48"
      width={size}
    >
      {/* Upper icy ribbon fold */}
      <path
        className="brand-svg--teyrin-light"
        d="M10.4 7.5h31.2c1.4 0 2.1 1.65 1.15 2.68l-5.3 5.72H6.6c-1.45 0-2.18-1.74-1.15-2.77l3.2-3.2c.46-.46 1.09-.73 1.75-.73v-1.7Z"
      />
      {/* Deep royal ribbon crossbar + upper stem */}
      <path
        className="brand-svg--teyrin-deep"
        d="M5.45 14.1c.68-.98 1.82-1.56 3.03-1.56h19.6l-7.1 8.45c-1.1 1.31-1.7 2.97-1.7 4.68v5.55l-3.05 2.4V20.6c0-1.35-1.1-2.45-2.45-2.45H7.2c-2.05 0-3.15-2.37-1.75-4.05Z"
      />
      {/* Diagonal sweeping ribbon across the T junction */}
      <path
        className="brand-svg--teyrin-highlight"
        d="M27.7 13.6c3.05-1.45 6.45-1.95 10.1-1.65l2.7-.2-5.4 6.15c-2.65 3-6.4 4.7-10.35 4.7l-7.5 6.35v-4.2c0-4.95 3.4-9.1 10.45-11.15Z"
      />
      {/* Lower vibrant cyan-blue ribbon tail */}
      <path
        className="brand-svg--teyrin-mid"
        d="M17.25 29.8 29.3 20.9v11.75c0 1.48-.72 2.86-1.94 3.7l-7.55 5.2c-1.36.93-3.21-.05-3.21-1.7V32.1c0-.9.23-1.62.65-2.3Z"
      />
    </svg>
  );
}

export function normalizeBrandLogoKey(logoKey: string): BrandLogoKey {
  const key = logoKey.trim().toLowerCase();
  return KNOWN_KEYS.has(key) ? (key as BrandLogoKey) : "mcp";
}

export interface BrandLogoProps {
  readonly className?: string;
  readonly logoKey: string;
  readonly size?: number;
}

/**
 * Brand colours for connectors without a bundled mark: they get a lettered
 * tile in that colour instead of the generic plug, so the directory stays
 * scannable. Anything not listed uses a neutral tile.
 */
const MONOGRAM_BRAND_KEYS = new Set([
  "ahrefs",
  "amplitude",
  "apify",
  "attio",
  "canva",
  "clickup",
  "close",
  "dropbox",
  "fireflies",
  "gamma",
  "granola",
  "huggingface",
  "miro",
  "mixpanel",
  "monday",
  "neon",
  "posthog",
  "prisma",
  "webflow",
  "wix",
  "zapier",
]);

function monogramFill(logoKey: string): string {
  return MONOGRAM_BRAND_KEYS.has(logoKey)
    ? `var(--teyrin-brand-monogram-${logoKey})`
    : "var(--teyrin-brand-monogram-default)";
}

function MonogramLogo({
  className,
  logoKey,
  size,
}: {
  readonly className: string | undefined;
  readonly logoKey: string;
  readonly size: number;
}) {
  const letter = logoKey.charAt(0).toUpperCase();
  return (
    <svg
      aria-hidden
      className={
        className
          ? `brand-logo brand-logo--monogram ${className}`
          : "brand-logo brand-logo--monogram"
      }
      data-brand-logo="monogram"
      height={size}
      viewBox="0 0 24 24"
      width={size}
    >
      <rect
        fill={monogramFill(logoKey)}
        height="22"
        rx="6"
        width="22"
        x="1"
        y="1"
      />
      <text
        dominantBaseline="central"
        fill="var(--teyrin-brand-monogram-ink)"
        fontFamily="inherit"
        fontSize="12"
        fontWeight="700"
        textAnchor="middle"
        x="12"
        y="12.5"
      >
        {letter}
      </text>
    </svg>
  );
}

export function BrandLogo({ className, logoKey, size = 24 }: BrandLogoProps) {
  const raw = logoKey.trim().toLowerCase();
  if (!KNOWN_KEYS.has(raw) && /^[a-z]/u.test(raw) && raw !== "mcp") {
    return <MonogramLogo className={className} logoKey={raw} size={size} />;
  }
  const key = normalizeBrandLogoKey(logoKey);
  const svgProps: SVGProps<SVGSVGElement> & {
    readonly "data-brand-logo": BrandLogoKey;
  } = {
    "aria-hidden": true,
    className: className
      ? `brand-logo brand-logo--${key} ${className}`
      : `brand-logo brand-logo--${key}`,
    "data-brand-logo": key,
    fill: "none",
    height: size,
    viewBox: "0 0 24 24",
    width: size,
  };

  switch (key) {
    case "gmail":
      return (
        <svg {...svgProps}>
          {/* Left blue pillar */}
          <path
            className="brand-svg--google-blue"
            d="M2.5 8.1v10.2c0 1.05.85 1.9 1.9 1.9h2.4v-8.1L2.5 8.1Z"
          />
          {/* Right green pillar */}
          <path
            className="brand-svg--google-green"
            d="M17.2 12.1v8.1h2.4c1.05 0 1.9-.85 1.9-1.9V8.1l-4.3 4Z"
          />
          {/* Top-right yellow corner */}
          <path
            className="brand-svg--google-yellow"
            d="M17.2 5.4v6.7l4.3-4V6.2c0-1.6-1.82-2.52-3.1-1.56l-1.2.76Z"
          />
          {/* Center red M */}
          <path
            className="brand-svg--google-red"
            d="M6.8 12.1V5.4L12 9.3l5.2-3.9v6.7L12 16l-5.2-3.9Z"
          />
          {/* Top-left red corner */}
          <path
            className="brand-svg--google-red"
            d="M2.5 6.2v1.9l4.3 4V5.4L5.6 4.64C4.32 3.68 2.5 4.6 2.5 6.2Z"
          />
        </svg>
      );

    case "google_calendar":
      return (
        <svg {...svgProps}>
          {/* Inner white/surface card */}
          <rect
            className="brand-svg--cal-surface"
            height="13.6"
            rx="1.2"
            width="13.6"
            x="5.2"
            y="5.2"
          />
          {/* Top-left blue */}
          <path
            className="brand-svg--google-blue"
            d="M5.2 2.5h11.3v3.5H6v10.5H2.5V5.2A2.7 2.7 0 0 1 5.2 2.5Z"
          />
          {/* Top-right yellow */}
          <path
            className="brand-svg--google-yellow"
            d="M16.5 2.5h2.3A2.7 2.7 0 0 1 21.5 5.2v11.3H18V6h-1.5V2.5Z"
          />
          {/* Bottom-left green */}
          <path
            className="brand-svg--google-green"
            d="M2.5 16.5H6V18h10.5v3.5H5.2a2.7 2.7 0 0 1-2.7-2.7v-2.3Z"
          />
          {/* Bottom-right red folded corner */}
          <path
            className="brand-svg--google-red"
            d="M16.5 18H18v-1.5h3.5l-5 5V18Z"
          />
          {/* Iconic "31" numerals */}
          <path
            className="brand-svg--google-blue"
            d="M8.35 14.55c-.46-.28-.78-.71-.92-1.26l1.1-.45c.1.38.34.67.74.67.44 0 .74-.26.74-.65 0-.42-.31-.66-.85-.66h-.5v-1.02h.45c.44 0 .73-.22.73-.59 0-.35-.26-.57-.64-.57-.36 0-.58.22-.68.55l-1.08-.45c.23-.69.85-1.17 1.78-1.17 1.07 0 1.82.61 1.82 1.52 0 .56-.29 1.01-.77 1.24v.04c.58.22.95.71.95 1.38 0 1.01-.85 1.67-1.99 1.67-.73 0-1.39-.24-1.88-.69Zm6.35.45h-1.24V10.5l-1.16.84-.62-.94 2.08-1.48h.94v6.08Z"
          />
        </svg>
      );

    case "google_drive":
      return (
        <svg {...svgProps}>
          {/* Left green ribbon */}
          <path
            className="brand-svg--drive-green"
            d="M8.45 3.6 2.3 14.25l3.05 5.3 6.15-10.65L8.45 3.6Z"
          />
          {/* Right yellow ribbon */}
          <path
            className="brand-svg--drive-yellow"
            d="M15.55 3.6H8.45l6.15 10.65h7.1L15.55 3.6Z"
          />
          {/* Bottom blue ribbon */}
          <path
            className="brand-svg--drive-blue"
            d="M8.4 14.25 5.35 19.55h13.3l3.05-5.3H8.4Z"
          />
        </svg>
      );

    case "outlook":
      return (
        <svg {...svgProps}>
          {/* Right envelope flap / body */}
          <rect
            className="brand-svg--outlook-light"
            height="12.5"
            rx="2"
            width="13"
            x="9"
            y="6.25"
          />
          <path
            className="brand-svg--outlook-mid"
            d="M9.5 7.5 15.5 12l6-4.5v9.25a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2V7.5Z"
          />
          {/* Front blue O tile */}
          <rect
            className="brand-svg--outlook-dark"
            height="13.5"
            rx="2.4"
            width="12.5"
            x="2"
            y="5.25"
          />
          {/* White O */}
          <path
            className="brand-svg--outlook-ink"
            d="M8.25 8.4c-2.02 0-3.45 1.54-3.45 3.6s1.43 3.6 3.45 3.6 3.45-1.54 3.45-3.6-1.43-3.6-3.45-3.6Zm0 5.55c-1.05 0-1.76-.84-1.76-1.95s.71-1.95 1.76-1.95 1.76.84 1.76 1.95-.71 1.95-1.76 1.95Z"
          />
        </svg>
      );

    case "icloud":
      return (
        <svg {...svgProps}>
          <path
            className="brand-svg--icloud-mark"
            d="M17.8 18.2H6.85a4.35 4.35 0 0 1-.82-8.62A5.65 5.65 0 0 1 16.9 7.95a4.15 4.15 0 0 1 4.6 4.12c0 3.38-1.65 6.13-3.7 6.13Z"
          />
        </svg>
      );

    case "email":
      return (
        <svg {...svgProps}>
          <rect
            className="brand-svg--email-stroke"
            height="15"
            rx="3"
            strokeWidth="1.8"
            width="19"
            x="2.5"
            y="4.5"
          />
          <path
            className="brand-svg--email-stroke"
            d="m4.2 6.8 6.84 5.12a1.6 1.6 0 0 0 1.92 0l6.84-5.12"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.8"
          />
        </svg>
      );

    case "spotify":
      return (
        <svg {...svgProps}>
          <circle
            className="brand-svg--spotify-mark"
            cx="12"
            cy="12"
            r="9.75"
          />
          <path
            className="brand-svg--spotify-ink"
            d="M7.3 9.75c3.2-.95 7.45-.72 10.1.78M8.1 12.75c2.6-.72 6.05-.52 8.25.72M8.85 15.6c2.05-.52 4.75-.38 6.55.58"
            strokeLinecap="round"
            strokeWidth="1.65"
          />
        </svg>
      );

    case "google":
      return (
        <svg {...svgProps}>
          <path
            className="brand-svg--google-blue"
            d="M21.35 12.22c0-.72-.06-1.4-.18-2.06H12v3.9h5.24a4.48 4.48 0 0 1-1.94 2.94v2.45h3.14c1.84-1.7 2.91-4.2 2.91-7.23Z"
          />
          <path
            className="brand-svg--google-green"
            d="M12 21.75c2.63 0 4.84-.87 6.45-2.36l-3.14-2.45c-.87.58-1.99.93-3.31.93-2.54 0-4.7-1.72-5.47-4.03H3.29v2.52A9.75 9.75 0 0 0 12 21.75Z"
          />
          <path
            className="brand-svg--google-yellow"
            d="M6.53 13.84a5.88 5.88 0 0 1 0-3.68V7.64H3.29a9.76 9.76 0 0 0 0 8.72l3.24-2.52Z"
          />
          <path
            className="brand-svg--google-red"
            d="M12 6.13c1.43 0 2.71.49 3.72 1.46l2.79-2.79C16.83 3.24 14.62 2.25 12 2.25a9.75 9.75 0 0 0-8.71 5.39l3.24 2.52c.77-2.31 2.93-4.03 5.47-4.03Z"
          />
        </svg>
      );

    case "microsoft":
      return (
        <svg {...svgProps}>
          <rect
            className="brand-svg--ms-red"
            height="8.6"
            rx="0.9"
            width="8.6"
            x="2.7"
            y="2.7"
          />
          <rect
            className="brand-svg--ms-green"
            height="8.6"
            rx="0.9"
            width="8.6"
            x="12.7"
            y="2.7"
          />
          <rect
            className="brand-svg--ms-blue"
            height="8.6"
            rx="0.9"
            width="8.6"
            x="2.7"
            y="12.7"
          />
          <rect
            className="brand-svg--ms-yellow"
            height="8.6"
            rx="0.9"
            width="8.6"
            x="12.7"
            y="12.7"
          />
        </svg>
      );

    case "github":
      return (
        <svg {...svgProps}>
          <path
            d="M12 2.25a9.75 9.75 0 0 0-3.08 19c.49.09.67-.21.67-.47v-1.66c-2.72.59-3.29-1.15-3.29-1.15-.44-1.13-1.08-1.43-1.08-1.43-.89-.61.07-.6.07-.6.98.07 1.5 1.01 1.5 1.01.87 1.49 2.28 1.06 2.84.81.09-.63.34-1.06.62-1.31-2.17-.25-4.46-1.09-4.46-4.83 0-1.07.38-1.94 1.01-2.63-.1-.25-.44-1.24.1-2.59 0 0 .82-.26 2.68 1a9.33 9.33 0 0 1 4.88 0c1.86-1.26 2.68-1 2.68-1 .54 1.35.2 2.34.1 2.59.63.69 1.01 1.56 1.01 2.63 0 3.75-2.29 4.58-4.47 4.82.35.3.66.9.66 1.81v2.68c0 .26.18.57.68.47A9.75 9.75 0 0 0 12 2.25Z"
            fill="currentColor"
          />
        </svg>
      );

    case "notion":
      return (
        <svg {...svgProps}>
          <path
            d="M4.5 5.4 14.8 3c.7-.15 1.25.05 1.75.42l2.9 2.1c.35.26.55.56.55 1.05v12.1c0 .8-.35 1.35-1.18 1.48l-11.95 1.75c-.82.12-1.3-.12-1.78-.72l-2.05-2.68c-.35-.46-.54-.86-.54-1.44V6.95c0-.85.45-1.38 1.35-1.55Z"
            stroke="currentColor"
            strokeLinejoin="round"
            strokeWidth="1.7"
          />
          <path
            d="M8.5 16.8V9.2h1.65l3.7 5.25V9.2h1.55v7.6h-1.6l-3.75-5.35v5.35H8.5Z"
            fill="currentColor"
          />
        </svg>
      );

    case "sentry":
      return (
        <svg {...svgProps}>
          <path
            className="brand-svg--sentry-mark"
            d="M12.95 4.02a1.1 1.1 0 0 0-1.9 0L7.7 9.85a8.6 8.6 0 0 1 5.95 7.95h-1.8a6.8 6.8 0 0 0-5.08-6.4L5.2 14.12a4.6 4.6 0 0 1 3.75 3.68H3.9a1.1 1.1 0 0 1-.95-1.65l7.95-13.7a1.1 1.1 0 0 1 1.9 0l8.25 14.2a1.1 1.1 0 0 1-.95 1.65h-4.62a10.4 10.4 0 0 0-5.4-8.9l1.02-1.76a12.1 12.1 0 0 1 6.18 8.86h1.35L12.95 4.02Z"
          />
        </svg>
      );

    case "slack":
      return (
        <svg {...svgProps}>
          <path
            className="brand-svg--slack-blue"
            d="M6.2 14.1a1.7 1.7 0 1 1-1.7-1.7h1.7v1.7Zm.85 0a1.7 1.7 0 1 1 3.4 0v4.25a1.7 1.7 0 1 1-3.4 0V14.1Z"
          />
          <path
            className="brand-svg--slack-green"
            d="M9.9 6.2a1.7 1.7 0 1 1 1.7-1.7v1.7H9.9Zm0 .85a1.7 1.7 0 1 1 0 3.4H5.65a1.7 1.7 0 1 1 0-3.4H9.9Z"
          />
          <path
            className="brand-svg--slack-yellow"
            d="M17.8 9.9a1.7 1.7 0 1 1 1.7 1.7h-1.7V9.9Zm-.85 0a1.7 1.7 0 1 1-3.4 0V5.65a1.7 1.7 0 1 1 3.4 0V9.9Z"
          />
          <path
            className="brand-svg--slack-red"
            d="M14.1 17.8a1.7 1.7 0 1 1-1.7 1.7v-1.7h1.7Zm0-.85a1.7 1.7 0 1 1 0-3.4h4.25a1.7 1.7 0 1 1 0 3.4H14.1Z"
          />
        </svg>
      );

    case "linear":
      return (
        <svg {...svgProps}>
          <path
            className="brand-svg--linear-mark"
            d="M3.12 13.72a9.06 9.06 0 0 0 7.16 7.16l-7.16-7.16Zm-.24-2.7 10.1 10.1c.68-.1 1.33-.3 1.94-.56L3.44 9.08c-.26.61-.46 1.26-.56 1.94Zm1.2-3.54 12.44 12.44c.5-.33.96-.7 1.39-1.12L5.2 6.09c-.42.43-.79.89-1.12 1.39Zm2.37-2.29 12.36 12.36A9.05 9.05 0 0 0 6.45 5.19Z"
          />
        </svg>
      );

    case "jira":
      return (
        <svg {...svgProps}>
          <path
            className="brand-svg--jira-mark"
            d="M20.2 3.25H11.6a3.9 3.9 0 0 0 3.9 3.9h1.6v1.55a3.9 3.9 0 0 0 3.9 3.9V4.05a.8.8 0 0 0-.8-.8Z"
          />
          <path
            className="brand-svg--jira-mark"
            d="M15.9 7.55H7.3a3.9 3.9 0 0 0 3.9 3.9h1.6v1.55a3.9 3.9 0 0 0 3.9 3.9V8.35a.8.8 0 0 0-.8-.8Z"
            opacity="0.82"
          />
          <path
            className="brand-svg--jira-mark"
            d="M11.6 11.85H3a3.9 3.9 0 0 0 3.9 3.9h1.6v1.55a3.9 3.9 0 0 0 3.9 3.9v-8.55a.8.8 0 0 0-.8-.8Z"
            opacity="0.62"
          />
        </svg>
      );

    case "confluence":
      return (
        <svg {...svgProps}>
          <path
            className="brand-svg--confluence-mark"
            d="M4.2 15.8c-.32.52-.62 1.1-.88 1.54a.78.78 0 0 0 .28 1.07l3.2 1.94a.78.78 0 0 0 1.08-.27c.25-.44.56-.98.95-1.56 1.5-2.22 3.04-1.95 5.75-.64l3.1 1.5a.78.78 0 0 0 1.04-.38l1.56-3.44a.78.78 0 0 0-.37-1.02l-3.05-1.48c-5.38-2.6-9.84-2.16-12.66 2.74Z"
          />
          <path
            className="brand-svg--confluence-mark"
            d="M19.8 8.2c.32-.52.62-1.1.88-1.54a.78.78 0 0 0-.28-1.07l-3.2-1.94a.78.78 0 0 0-1.08.27c-.25.44-.56.98-.95 1.56-1.5 2.22-3.04 1.95-5.75.64l-3.1-1.5a.78.78 0 0 0-1.04.38L3.72 8.44a.78.78 0 0 0 .37 1.02l3.05 1.48c5.38 2.6 9.84 2.16 12.66-2.74Z"
            opacity="0.76"
          />
        </svg>
      );

    case "asana":
      return (
        <svg {...svgProps}>
          <circle className="brand-svg--asana-mark" cx="12" cy="7.2" r="3.45" />
          <circle
            className="brand-svg--asana-mark"
            cx="6.7"
            cy="16.2"
            r="3.45"
          />
          <circle
            className="brand-svg--asana-mark"
            cx="17.3"
            cy="16.2"
            r="3.45"
          />
        </svg>
      );

    case "figma":
      return (
        <svg {...svgProps}>
          <path
            className="brand-svg--figma-red"
            d="M9 3h3v6H9a3 3 0 1 1 0-6Z"
          />
          <path
            className="brand-svg--figma-coral"
            d="M12 3h3a3 3 0 1 1 0 6h-3V3Z"
          />
          <path
            className="brand-svg--figma-purple"
            d="M9 9h3v6H9a3 3 0 1 1 0-6Z"
          />
          <circle className="brand-svg--figma-blue" cx="15" cy="12" r="3" />
          <path
            className="brand-svg--figma-green"
            d="M9 15h3v3a3 3 0 1 1-3-3Z"
          />
        </svg>
      );

    case "stripe":
      return (
        <svg {...svgProps}>
          <rect
            className="brand-svg--stripe-mark"
            height="20"
            rx="5"
            width="20"
            x="2"
            y="2"
          />
          <path
            className="brand-svg--stripe-ink"
            d="M11.12 9.48c0-.66.55-.94 1.44-.94 1.3 0 2.74.4 3.9 1.06V6.26A9.8 9.8 0 0 0 12.56 5.6c-3.1 0-5.16 1.62-5.16 4.24 0 4.06 5.58 3.4 5.58 5.14 0 .8-.7 1.06-1.68 1.06-1.46 0-3.1-.58-4.4-1.38v3.46c1.42.6 2.88.92 4.4.92 3.18 0 5.36-1.56 5.36-4.22 0-4.36-5.54-3.58-5.54-5.34Z"
          />
        </svg>
      );

    case "hubspot":
      return (
        <svg {...svgProps}>
          <circle
            className="brand-svg--hubspot-stroke"
            cx="14.2"
            cy="12.6"
            r="3.6"
            strokeWidth="2.1"
          />
          <circle
            className="brand-svg--hubspot-mark"
            cx="14.2"
            cy="4.6"
            r="2"
          />
          <circle
            className="brand-svg--hubspot-mark"
            cx="6.1"
            cy="17.2"
            r="2.1"
          />
          <circle
            className="brand-svg--hubspot-mark"
            cx="19.6"
            cy="17.9"
            r="1.65"
          />
          <path
            className="brand-svg--hubspot-stroke"
            d="M14.2 6.5v2.5M11.1 14.5l-3.4 1.9M16.9 15.2l1.6 1.5"
            strokeLinecap="round"
            strokeWidth="2"
          />
        </svg>
      );

    case "salesforce":
      return (
        <svg {...svgProps}>
          <path
            className="brand-svg--salesforce-mark"
            d="M10.1 4.7a4.35 4.35 0 0 1 3.7 2.05 3.55 3.55 0 0 1 5.05 2.38 3.25 3.25 0 0 1-.42 6.45 3.2 3.2 0 0 1-1.22-.24 3.5 3.5 0 0 1-5.58 1.52 3.85 3.85 0 0 1-5.68-.62 3.35 3.35 0 0 1-1.35-6.42A4.35 4.35 0 0 1 10.1 4.7Z"
          />
          <path
            className="brand-svg--salesforce-detail"
            d="M9.6 10.45c-.85 0-1.45.46-1.45 1.12 0 .62.45.92 1.2 1.08.56.12.76.24.76.48 0 .26-.25.43-.64.43-.46 0-.88-.18-1.22-.45l-.44.82c.44.32 1.02.52 1.66.52 1.02 0 1.68-.5 1.68-1.28 0-.68-.44-.98-1.26-1.15-.5-.1-.7-.2-.7-.42 0-.22.2-.36.52-.36.38 0 .74.14 1.04.34l.42-.8a2.7 2.7 0 0 0-1.57-.28Zm4.55-.8c-.96 0-1.54.54-1.7 1.48l-.14.82h-.7l-.14.84h.7l-.4 2.36h1.02l.4-2.36h.88l.14-.84h-.88l.12-.72c.08-.44.28-.66.68-.66.2 0 .38.04.52.1l.2-.86a1.9 1.9 0 0 0-.6-.16Z"
          />
        </svg>
      );

    case "airtable":
      return (
        <svg {...svgProps}>
          <path
            className="brand-svg--google-yellow"
            d="M12 4 3.8 7.5 12 11l8.2-3.5L12 4Z"
          />
          <path
            className="brand-svg--google-red"
            d="M3.5 9.2v7.6c0 .5.5.85.96.64l6.64-3.1V12.5L3.5 9.2Z"
          />
          <path
            className="brand-svg--google-blue"
            d="M20.5 9.2v7.6c0 .5-.5.85-.96.64l-6.64-3.1V12.5l7.6-3.3Z"
          />
        </svg>
      );

    case "todoist":
      return (
        <svg {...svgProps}>
          <rect
            className="brand-svg--todoist-mark"
            height="20"
            rx="5"
            width="20"
            x="2"
            y="2"
          />
          <path
            className="brand-svg--todoist-ink"
            d="M4.4 8.5 8.6 10.9 18.8 5.4M4.4 12.6 8.6 15 18.8 9.5M4.4 16.7 8.6 19.1 18.8 13.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.85"
          />
        </svg>
      );

    case "intercom":
      return (
        <svg {...svgProps}>
          <rect
            className="brand-svg--intercom-stroke"
            height="17.5"
            rx="4"
            strokeWidth="1.8"
            width="17.5"
            x="3.25"
            y="3.25"
          />
          <path
            className="brand-svg--intercom-stroke"
            d="M7.5 8v5M10.5 7.2v6.6M13.5 7.2v6.6M16.5 8v5M7.4 15.8c2.6 1.75 6.6 1.75 9.2 0"
            strokeLinecap="round"
            strokeWidth="1.7"
          />
        </svg>
      );

    case "discord":
      return (
        <svg {...svgProps}>
          <path
            className="brand-svg--discord-mark"
            d="M18.9 5.9a14.8 14.8 0 0 0-3.7-1.15c-.16.29-.35.67-.48.98a13.7 13.7 0 0 0-5.44 0 9.6 9.6 0 0 0-.48-.98A14.9 14.9 0 0 0 5.1 5.9C2.75 9.42 2.12 12.86 2.43 16.25a14.9 14.9 0 0 0 4.53 2.3c.37-.5.7-1.03.98-1.6a9.6 9.6 0 0 1-1.54-.74l.38-.3a10.4 10.4 0 0 0 10.44 0l.38.3c-.49.29-1.01.54-1.54.74.28.57.61 1.1.98 1.6a14.8 14.8 0 0 0 4.53-2.3c.37-3.93-.63-7.34-2.67-10.35ZM9.1 14.15c-.9 0-1.65-.83-1.65-1.85s.73-1.85 1.65-1.85c.93 0 1.66.83 1.65 1.85 0 1.02-.73 1.85-1.65 1.85Zm5.8 0c-.9 0-1.65-.83-1.65-1.85s.73-1.85 1.65-1.85c.93 0 1.66.83 1.65 1.85 0 1.02-.72 1.85-1.65 1.85Z"
          />
        </svg>
      );

    case "cloudflare":
      return (
        <svg {...svgProps}>
          {/* Iconic Cloudflare orange cloud + amber right wing */}
          <path
            className="brand-svg--cloudflare-primary"
            d="M16.95 16.5H5.8a3.1 3.1 0 0 1-.4-6.17A4.85 4.85 0 0 1 14.65 8.8a3.7 3.7 0 0 1 2.3 7.7Z"
          />
          <path
            className="brand-svg--cloudflare-secondary"
            d="M17.4 16.5h3.15a2.15 2.15 0 0 0 .32-4.27 2.8 2.8 0 0 0-3.47-1.63v5.9Z"
          />
        </svg>
      );

    case "supabase":
      return (
        <svg {...svgProps}>
          <path
            className="brand-svg--supabase-mark"
            d="M13.5 20.8c-.52.66-1.56.3-1.57-.54l-.18-6.46h7.56c1.05 0 1.64-1.2.99-2.02L10.5 3.2c.52-.66 1.56-.3 1.57.54l.18 6.46H4.69c-1.05 0-1.64 1.2-.99 2.02l9.8 8.58Z"
          />
        </svg>
      );

    case "vercel":
      return (
        <svg {...svgProps}>
          <path d="M12 4 21.2 19.8H2.8L12 4Z" fill="currentColor" />
        </svg>
      );

    case "netlify":
      return (
        <svg {...svgProps}>
          <path
            className="brand-svg--netlify-mark"
            d="m12 2.8 9.2 9.2-9.2 9.2L2.8 12 12 2.8Z"
          />
          <path
            className="brand-svg--netlify-ink"
            d="M9 15V9l6 6V9"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.9"
          />
        </svg>
      );

    case "postgres":
      return (
        <svg {...svgProps}>
          <path
            className="brand-svg--postgres-mark"
            d="M12.2 3.4c-1.8 0-3.2.52-4.25 1.35C6.8 3.9 5.2 3.65 3.85 4.45 2.4 5.3 2 7.35 2.45 9.8c.42 2.25 1.65 4.55 3.3 5.35.95.46 1.8.22 2.35-.35.38.68.96 1.24 1.68 1.56.35 1.95 1.2 3.95 2.9 4.55 1.25.44 2.65-.08 3.05-1.15.26-.7-.05-1.5-.75-1.72-.62-.2-1.2.12-1.36.68-.18-.42-.26-1.15-.12-2.02.98-.14 1.92-.58 2.6-1.26.6.48 1.4.62 2.25.2 1.65-.8 2.85-3.05 3.25-5.3.44-2.45.05-4.5-1.4-5.35-1.35-.8-2.95-.55-4.1.3-1.02-.83-2.25-1.49-3.9-1.49Z"
          />
          <path
            className="brand-svg--postgres-stroke"
            d="M6.4 7.4c-1.05.45-1.55 2.15-1.1 4.15M17.8 7.4c1.05.45 1.55 2.15 1.1 4.15M9.8 14.1c-.45 1.15-.35 2.15.25 2.75M14.3 14.1c.42 1.05.35 1.95-.2 2.55"
            strokeLinecap="round"
            strokeWidth="1.25"
          />
          <circle
            className="brand-svg--postgres-detail"
            cx="9.6"
            cy="9.2"
            r="0.95"
          />
          <circle
            className="brand-svg--postgres-detail"
            cx="14.6"
            cy="9.2"
            r="0.95"
          />
        </svg>
      );

    case "context7":
      return (
        <svg {...svgProps}>
          <path
            className="brand-svg--context7-ink"
            d="M11.6 7.4A4.6 4.6 0 0 0 7.9 6C5.1 6 3 8.5 3 12s2.1 6 4.9 6c1.5 0 2.8-.55 3.7-1.5l-1.45-1.65c-.55.58-1.26.9-2.15.9-1.62 0-2.75-1.52-2.75-3.75s1.13-3.75 2.75-3.75c.86 0 1.56.32 2.1.88l1.5-1.73Z"
          />
          <path
            className="brand-svg--context7-accent"
            d="M13 6.3h8v2.15l-4.55 9.25h-2.55l4.48-9.15H13V6.3Z"
          />
        </svg>
      );

    case "paypal":
      return (
        <svg {...svgProps}>
          <path
            className="brand-svg--paypal-mark"
            d="M7.6 18.8 9.5 6.2h5.2c2.2 0 3.7 1.15 3.3 3.45-.4 2.35-2.1 3.55-4.4 3.55h-2.1l-.9 5.6h-3Z"
          />
          <path
            className="brand-svg--paypal-mark"
            d="M10.4 20.4 11.7 12h3.5c1.8 0 3 .9 2.7 2.75-.32 1.85-1.65 2.8-3.45 2.8h-1.6l-.5 2.85h-1.95Z"
            opacity="0.6"
          />
        </svg>
      );

    case "teyrin":
      return <TeyrinRibbonMark className={className} size={size} />;

    default:
      return (
        <svg {...svgProps}>
          <path
            d="M9 4v4.5M15 4v4.5M6.5 8.5h11v3a5.5 5.5 0 0 1-11 0v-3ZM12 17v3.5"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.8"
          />
        </svg>
      );
  }
}
