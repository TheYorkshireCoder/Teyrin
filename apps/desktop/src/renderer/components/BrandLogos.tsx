import type { SVGProps } from "react";

export type BrandLogoKey =
  | "ahrefs"
  | "airtable"
  | "amplitude"
  | "apify"
  | "asana"
  | "attio"
  | "canva"
  | "clickup"
  | "close"
  | "cloudflare"
  | "confluence"
  | "context7"
  | "discord"
  | "dropbox"
  | "email"
  | "figma"
  | "fireflies"
  | "gamma"
  | "github"
  | "gitlab"
  | "gmail"
  | "google"
  | "google_calendar"
  | "google_drive"
  | "granola"
  | "hubspot"
  | "huggingface"
  | "icloud"
  | "intercom"
  | "jira"
  | "linear"
  | "mcp"
  | "microsoft"
  | "miro"
  | "mixpanel"
  | "monday"
  | "neon"
  | "netlify"
  | "notion"
  | "outlook"
  | "paypal"
  | "pipedrive"
  | "postgres"
  | "posthog"
  | "prisma"
  | "salesforce"
  | "sentry"
  | "slack"
  | "spotify"
  | "stripe"
  | "supabase"
  | "teyrin"
  | "todoist"
  | "vercel"
  | "webflow"
  | "wix"
  | "zapier";

const KNOWN_KEYS: ReadonlySet<string> = new Set<BrandLogoKey>([
  "ahrefs",
  "airtable",
  "amplitude",
  "apify",
  "asana",
  "attio",
  "canva",
  "clickup",
  "close",
  "cloudflare",
  "confluence",
  "context7",
  "discord",
  "dropbox",
  "email",
  "figma",
  "fireflies",
  "gamma",
  "github",
  "gitlab",
  "gmail",
  "google",
  "google_calendar",
  "google_drive",
  "granola",
  "hubspot",
  "huggingface",
  "icloud",
  "intercom",
  "jira",
  "linear",
  "mcp",
  "microsoft",
  "miro",
  "mixpanel",
  "monday",
  "neon",
  "netlify",
  "notion",
  "outlook",
  "paypal",
  "pipedrive",
  "postgres",
  "posthog",
  "prisma",
  "salesforce",
  "sentry",
  "slack",
  "spotify",
  "stripe",
  "supabase",
  "teyrin",
  "todoist",
  "vercel",
  "webflow",
  "wix",
  "zapier",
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

    case "ahrefs":
      return (
        <svg {...svgProps} viewBox="0 0 128 128">
          <path
            d="m24 8v24h64v16l-26.104 0.456c-35.096 3.256-45.896 11.624-45.896 36.504v6.512c0 19.064 14.328 28.528 32 28.528 7.984 0 16.32-1.56 25.04-5.976l14.96-6.024v12h24v-112zm64 76-18.112 7.472c-6.296 3.488-12.832 5.344-17.92 5.344-6.288 0-11.968-1.136-11.968-8.816v-5.12c0.48-8.136 7.376-11.176 26.256-13.032l21.744-1.848z"
            fill="var(--teyrin-brand-monogram-ahrefs)"
          />
        </svg>
      );

    case "amplitude":
      return (
        <svg {...svgProps} viewBox="0 0 256 256">
          <path
            d="M128,0 C198.682731,0 256,57.3172691 256,128 C256,198.682731 198.682731,256 128,256 C57.3172691,256 0,198.734137 0,128 C0,57.2658635 57.3172691,0 128,0 Z M111.08755,39.1196787 C95.3060241,39.1710843 81.015261,64.5654618 68.7293173,114.531727 C60.0417671,114.428916 52.0738956,114.274699 44.6200803,114.171888 L43.4891566,114.171888 C42.5638554,114.120482 41.6385542,114.171888 40.713253,114.274699 C36.497992,115.045783 33.4650602,118.746988 33.4650602,123.013655 C33.4650602,127.383133 36.7036145,131.135743 41.0216867,131.804016 L41.124498,131.906827 L64.7196787,131.906827 C62.5092369,141.879518 60.6072289,151.800803 59.0136546,161.310843 L58.2939759,165.474699 L58.2939759,165.680321 C58.2939759,167.685141 59.3220884,169.535743 61.0184739,170.615261 C63.7429719,172.363052 67.3927711,171.540562 69.1405622,168.816064 L69.2947791,168.970281 L80.8610442,131.906827 L136.584739,131.906827 C140.851406,148.048193 145.272289,164.652209 151.13253,180.279518 C154.268273,188.658635 161.567871,208.192771 173.80241,208.295582 L173.956627,208.295582 C192.873896,208.295582 200.276305,177.709237 205.159839,157.455422 C206.239357,153.085944 207.113253,149.333333 207.987149,146.55743 L208.346988,145.426506 L208.398639,145.260296 C208.799202,143.815444 207.983341,142.271724 206.547791,141.776707 C205.057028,141.262651 203.360643,142.033735 202.846586,143.575904 L202.435341,144.706827 C200.841767,149.179116 199.351004,153.342972 198.014458,157.095582 L197.911647,157.404016 C189.686747,180.587952 185.985542,191.17751 178.634538,191.17751 L178.171888,191.17751 C168.764659,191.17751 159.974297,153.034538 156.632932,138.692369 C156.06747,136.2249 155.553414,133.911647 155.039357,131.906827 L215.697992,131.906827 C216.77751,131.906827 217.857028,131.649799 218.833735,131.135743 L218.881124,131.097189 C218.936546,131.058635 219.013655,131.02008 219.090763,130.981526 L219.399197,130.775904 L219.553414,130.673092 C219.707631,130.570281 219.861847,130.46747 220.016064,130.313253 L220.243135,130.124799 C221.357028,129.156426 222.146185,127.804016 222.483534,126.406426 C223.254618,122.756627 220.838554,119.158233 217.188755,118.438554 L216.880321,118.438554 C216.520482,118.387149 216.212048,118.335743 215.852209,118.335743 L214.926908,118.232932 C193.490763,116.690763 171.437751,116.073896 150.721285,115.662651 L150.66988,115.508434 C140.645783,77.7253012 128.051406,39.1196787 111.08755,39.1196787 Z M110.419277,56.1349398 C111.293173,56.1349398 112.115663,56.648996 112.835341,57.5742972 C114.583133,60.3502008 117.66747,66.5702811 122.24257,80.346988 C125.378313,89.8056225 128.771084,101.57751 132.369478,115.251406 C118.695582,115.045783 104.918876,114.891566 91.5534137,114.737349 L84.7678715,114.685944 C92.4273092,84.7678715 101.731727,62.097992 108.568675,56.7518072 C109.134137,56.3919679 109.751004,56.1349398 110.419277,56.1349398 Z"
            fill="var(--teyrin-brand-monogram-amplitude)"
          />
        </svg>
      );

    case "apify":
      return (
        <svg {...svgProps} viewBox="0 0 256 256">
          <path
            d="M146.81,0 L252.12,0 C254.26,0 256,1.74 256,3.88 L256,164.82 C256,168.68 250.99,170.17 248.88,166.94 L143.56,6 C141.88,3.42 143.73,0 146.81,0 Z"
            fill="var(--teyrin-brand-monogram-apify)"
          />
          <path
            d="M109.19,0 L3.88,0 C1.74,0 0,1.74 0,3.88 L0,164.82 C0,168.68 5.01,170.17 7.12,166.94 L112.44,6 C114.12,3.42 112.27,0 109.19,0 Z"
            fill="var(--teyrin-brand-google-green)"
          />
          <path
            d="M126.2,128.86 L6.56,249.39 C4.13,251.84 5.87,256 9.31,256 L246.78,256 C250.22,256 251.96,251.87 249.56,249.41 L131.72,128.88 C130.21,127.33 127.72,127.32 126.2,128.86 Z"
            fill="var(--teyrin-brand-monogram-zapier)"
          />
        </svg>
      );

    case "attio":
      return (
        <svg {...svgProps} viewBox="0 0 69 56">
          <path
            d="M67.49 39.03 61.79 29.91l-.48-.77c-.85-1.36-2.32-2.18-3.92-2.18l-9.18-.03-.64 1.03-10.96 17.55-.61.97 4.6 7.34c.84 1.37 2.31 2.18 3.93 2.18h12.86c1.58 0 3.08-.84 3.92-2.18l.46-.73 5.72-9.15c.94-1.49.94-3.42 0-4.91Zm-1.74 3.82-5.71 9.13c-.23.33-.53.36-.65.36-.13 0-.45-.04-.66-.37l-5.71-9.13a3.6 3.6 0 0 1 0-2.71l5.7-9.13c.2-.33.53-.37.67-.37.13 0 .46.04.66.37l5.7 9.12c.52.83.52 1.9 0 2.73Z"
            fill="currentColor"
          />
          <path
            d="M50.63 16.97c.93-1.5.93-3.42 0-4.91L44.46 2.17A4.6 4.6 0 0 0 40.53 0H27.67a4.6 4.6 0 0 0-3.93 2.18L.71 39.03c-.95 1.5-.95 3.41 0 4.91l6.17 9.89A4.6 4.6 0 0 0 10.81 56h12.86a4.6 4.6 0 0 0 3.93-2.18l5.07-8.11 17.96-28.74Zm-1.34-2.46c0 .47-.13.95-.4 1.37L26.33 51.98c-.2.33-.53.37-.66.37-.13 0-.45-.04-.66-.37l-5.7-9.13a2.6 2.6 0 0 1 0-2.73L41.86 4.03c.21-.33.53-.37.67-.37.13 0 .45.04.66.37l5.7 9.12c.27.42.4.89.4 1.36Z"
            fill="currentColor"
          />
        </svg>
      );

    case "canva":
      return (
        <svg {...svgProps}>
          <path
            d="M12 0C5.373 0 0 5.373 0 12s5.373 12 12 12 12-5.373 12-12S18.627 0 12 0zM6.962 7.68c.754 0 1.337.549 1.405 1.2.069.583-.171 1.097-.822 1.406-.343.171-.48.172-.549.069-.034-.069 0-.137.069-.206.617-.514.617-.926.548-1.508-.034-.378-.308-.618-.583-.618-1.2 0-2.914 2.674-2.674 4.629.103.754.549 1.646 1.509 1.646.308 0 .65-.103.96-.24.5-.264.799-.47 1.097-.8-.073-.885.704-2.046 1.851-2.046.515 0 .926.205.96.583.068.514-.377.582-.514.582s-.378-.034-.378-.17c-.034-.138.309-.07.275-.378-.035-.206-.24-.274-.446-.274-.72 0-1.131.994-1.029 1.611.035.275.172.549.447.549.205 0 .514-.31.617-.755.068-.308.343-.514.583-.514.102 0 .17.034.205.171v.138c-.034.137-.137.548-.102.651 0 .069.034.171.17.171.092 0 .436-.18.777-.459.117-.59.253-1.298.253-1.357.034-.24.137-.48.617-.48.103 0 .171.034.205.171v.138l-.136.617c.445-.583 1.097-.994 1.508-.994.172 0 .309.102.309.274 0 .103 0 .274-.069.446-.137.377-.309.96-.412 1.474 0 .137.035.274.207.274.171 0 .685-.206 1.096-.754l.007-.004c-.002-.068-.007-.134-.007-.202 0-.411.035-.754.104-.994.068-.274.411-.514.617-.514.103 0 .205.069.205.171 0 .035 0 .103-.034.137-.137.446-.24.857-.24 1.269 0 .24.034.582.102.788 0 .034.035.069.07.069.068 0 .548-.445.89-1.028-.308-.206-.48-.549-.48-.96 0-.72.446-1.097.858-1.097.343 0 .617.24.617.72 0 .308-.103.65-.274.96h.102a.77.77 0 0 0 .584-.24.293.293 0 0 1 .134-.117c.335-.425.83-.74 1.41-.74.48 0 .924.205.959.582.068.515-.378.618-.515.618l-.002-.002c-.138 0-.377-.035-.377-.172 0-.137.309-.068.274-.376-.034-.206-.24-.275-.446-.275-.686 0-1.13.891-1.028 1.611.034.275.171.583.445.583.206 0 .515-.308.652-.754.068-.274.343-.514.583-.514.103 0 .17.034.205.171 0 .069 0 .206-.137.652-.17.308-.171.48-.137.617.034.274.171.48.309.583.034.034.068.102.068.102 0 .069-.034.138-.137.138-.034 0-.068 0-.103-.035-.514-.205-.72-.548-.789-.891-.205.24-.445.377-.72.377-.445 0-.89-.411-.96-.926a1.609 1.609 0 0 1 .075-.649c-.203.13-.422.203-.623.203h-.17c-.447.652-.927 1.098-1.27 1.303a.896.896 0 0 1-.377.104c-.068 0-.171-.035-.205-.104-.095-.152-.156-.392-.193-.667-.481.527-1.145.805-1.453.805-.343 0-.548-.206-.582-.55v-.376c.102-.754.377-1.2.377-1.337a.074.074 0 0 0-.069-.07c-.24 0-1.028.824-1.166 1.373l-.103.445c-.068.309-.377.515-.582.515-.103 0-.172-.035-.206-.172v-.137l.046-.233c-.435.31-.87.508-1.075.508-.308 0-.48-.172-.514-.412-.206.274-.445.412-.754.412-.352 0-.696-.24-.862-.593-.244.275-.523.553-.852.764-.48.309-1.028.549-1.68.549-.582 0-1.097-.309-1.371-.583-.412-.377-.651-.96-.686-1.509-.205-1.68.823-3.84 2.4-4.8.378-.205.755-.343 1.132-.343zm9.77 3.291c-.104 0-.172.172-.172.343 0 .274.137.583.309.755a1.74 1.74 0 0 0 .102-.583c0-.343-.137-.515-.24-.515z"
            fill="var(--teyrin-brand-monogram-canva)"
          />
        </svg>
      );

    case "clickup":
      return (
        <svg {...svgProps}>
          <path
            d="M2 18.439l3.69-2.828c1.961 2.56 4.044 3.739 6.363 3.739 2.307 0 4.33-1.166 6.203-3.704L22 18.405C19.298 22.065 15.941 24 12.053 24 8.178 24 4.788 22.078 2 18.439zM12.04 6.15l-6.568 5.66-3.036-3.52L12.055 0l9.543 8.296-3.05 3.509z"
            fill="var(--teyrin-brand-monogram-clickup)"
          />
        </svg>
      );

    case "close":
      return (
        <svg {...svgProps}>
          <circle
            cx="12"
            cy="12"
            r="8.5"
            stroke="var(--teyrin-brand-postgres-mark)"
            strokeWidth="2.4"
          />
          <path
            d="M6.2 7.2c3.2-2.6 8.4-2.6 11.6 0M6.2 16.8c3.2 2.6 8.4 2.6 11.6 0"
            stroke="var(--teyrin-brand-google-green)"
            strokeLinecap="round"
            strokeWidth="2.4"
          />
          <path
            d="M7.8 5.8c4.4 3.4 4.4 9 0 12.4"
            stroke="var(--teyrin-brand-blue)"
            strokeLinecap="round"
            strokeWidth="2.4"
          />
          <path
            d="M16.2 5.8c-4.4 3.4-4.4 9 0 12.4"
            stroke="var(--teyrin-brand-google-yellow)"
            strokeLinecap="round"
            strokeWidth="2.4"
          />
        </svg>
      );

    case "dropbox":
      return (
        <svg {...svgProps}>
          <path
            d="M6 1.807L0 5.629l6 3.822 6.001-3.822L6 1.807zM18 1.807l-6 3.822 6 3.822 6-3.822-6-3.822zM0 13.274l6 3.822 6.001-3.822L6 9.452l-6 3.822zM18 9.452l-6 3.822 6 3.822 6-3.822-6-3.822zM6 18.371l6.001 3.822 6-3.822-6-3.822L6 18.371z"
            fill="var(--teyrin-brand-monogram-dropbox)"
          />
        </svg>
      );

    case "fireflies":
      return (
        <svg {...svgProps}>
          <rect
            fill="var(--teyrin-brand-monogram-fireflies)"
            height="20"
            rx="6"
            width="20"
            x="2"
            y="2"
          />
          <path
            d="M7.5 11.2 12 6.6l4.5 4.6-4.5 2.4-4.5-2.4Zm1.5 4.1 3 1.6 3-1.6-3 3.2-3-3.2Z"
            fill="var(--teyrin-brand-monogram-ink)"
          />
        </svg>
      );

    case "gamma":
      return (
        <svg {...svgProps}>
          <rect
            fill="var(--teyrin-brand-monogram-gamma)"
            height="20"
            rx="6"
            width="20"
            x="2"
            y="2"
          />
          <path
            d="M7.3 7.2h2.3l2.6 5.1 2.2-5.1h2.3l-3.4 7.4v2.6h-2.1v-2.6L7.3 7.2Z"
            fill="var(--teyrin-brand-monogram-ink)"
          />
        </svg>
      );

    case "gitlab":
      return (
        <svg {...svgProps}>
          <path
            d="m23.6004 9.5927-.0337-.0862L20.3.9814a.851.851 0 0 0-.3362-.405.8748.8748 0 0 0-.9997.0539.8748.8748 0 0 0-.29.4399l-2.2055 6.748H7.5375l-2.2057-6.748a.8573.8573 0 0 0-.29-.4412.8748.8748 0 0 0-.9997-.0537.8585.8585 0 0 0-.3362.4049L.4332 9.5015l-.0325.0862a6.0657 6.0657 0 0 0 2.0119 7.0105l.0113.0087.03.0213 4.976 3.7264 2.462 1.8633 1.4995 1.1321a1.0085 1.0085 0 0 0 1.2197 0l1.4995-1.1321 2.4619-1.8633 5.006-3.7489.0125-.01a6.0682 6.0682 0 0 0 2.0094-7.003z"
            fill="var(--teyrin-brand-monogram-gitlab)"
          />
        </svg>
      );

    case "granola":
      return (
        <svg {...svgProps} viewBox="0 0 32 32">
          <path
            d="M15.83 31.91c3.3 0 6.76-.73 8.15-1.74.89-.64 1.33-.58 2.12-1.33l.38-.35c3.02-2.48 4.76-5.68 4.76-9.84 0-6.76-4.79-11.36-11.64-11.36-6.03 0-10.63 3.84-10.63 8.76 0 4.47 3.49 7.68 8.47 7.68 1.54 0 2.86-.42 3.56-1.18l.98-1.08c.58-.56.86-1.92.86-3.61 0-1.33-1.59-2.67-3.02-2.67-.7 0-1.45.06-2.35.12-.72.05-1.42.73-1.52 1.57-.13.85-.46 1.54-.3 2.06.16.4-.3 1.16-.72 1.16-1.33 0-1.49-1.37-2.22-1.59-.35-.1-.41-.59-.08-.93-.26-.41-.38-.92-.38-1.49 0-2.92 3.55-5.36 6.92-5.36 1.54 0 2.94.25 4.22.76 2.28 1.14 3.77 3.84 3.77 6.98 0 5.36-4.76 9.26-11.1 9.26-3.46 0-5.84-1.08-8.19-3.71-1.9-2.16-2.83-4.63-2.83-8.16 0-5.58 6.45-12.56 14.54-12.56 2.28 0 4.03.41 6.72 1.56.89.38 2.19-.29 2.19-.98 0-.82-.74-1.31-2.16-1.81C22.71.34 20.62.09 17.83.09 11.8.09 6.4 2.69 3.07 7.23 1.57 9.4.76 13.08.76 15.89c0 2.12.5 4.95 1.17 6.5 1.3 3.05 2.15 4.2 3.55 5.52 1.32 1.24 4.1 2.86 10.35 4Z"
            fill="currentColor"
          />
        </svg>
      );

    case "huggingface":
      return (
        <svg {...svgProps}>
          <path
            d="M2.25 11.535c0-3.407 1.847-6.554 4.844-8.258a9.822 9.822 0 0 1 9.687 0c2.997 1.704 4.844 4.851 4.844 8.258 0 5.266-4.337 9.535-9.687 9.535S2.25 16.8 2.25 11.535Z"
            fill="var(--teyrin-brand-monogram-huggingface)"
          />
          <path
            d="M11.938 20.086c4.797 0 8.687-3.829 8.687-8.551 0-4.722-3.89-8.55-8.687-8.55-4.798 0-8.688 3.828-8.688 8.55 0 4.722 3.89 8.55 8.688 8.55Z"
            fill="var(--teyrin-brand-google-yellow)"
          />
          <path
            d="M11.875 15.113c2.457 0 3.25-2.156 3.25-3.263 0-.576-.393-.394-1.023-.089-.582.283-1.365.675-2.224.675-1.798 0-3.25-1.693-3.25-.586 0 1.107.79 3.263 3.25 3.263Z"
            fill="var(--teyrin-brand-google-red)"
          />
          <path
            d="M14.76 9.21c.32.108.445.753.767.585.447-.233.707-.708.659-1.204a1.235 1.235 0 0 0-.879-1.059 1.262 1.262 0 0 0-1.33.394c-.322.384-.377.92-.14 1.36.153.283.638-.177.925-.079Zm-5.887 0c-.32.108-.448.753-.768.585a1.226 1.226 0 0 1-.658-1.204c.048-.495.395-.913.878-1.059a1.262 1.262 0 0 1 1.33.394c.322.384.377.92.14 1.36-.152.283-.64-.177-.925-.079Z"
            fill="var(--teyrin-brand-monogram-attio)"
          />
        </svg>
      );

    case "miro":
      return (
        <svg {...svgProps}>
          <path
            d="M17.392 0H13.9L17 4.808 10.444 0H6.949l3.102 6.3L3.494 0H0l3.05 8.131L0 24h3.494L10.05 6.985 6.949 24h3.494L17 5.494 13.899 24h3.493L24 3.672 17.392 0z"
            fill="var(--teyrin-brand-monogram-miro)"
          />
        </svg>
      );

    case "mixpanel":
      return (
        <svg {...svgProps}>
          <path
            d="M6.967 9.996h3.053c-.763-.477-1.048-1.145-1.431-2.384L7.443 3.366C6.919 1.458 6.49.551 4.39.551H.004v1.145h.621c1.286 0 1.431.477 1.814 1.908L3.44 7.326c.524 1.814 1.337 2.67 3.53 2.67h-.003Zm7.06 0h3.053c2.194 0 2.956-.86 3.484-2.67l1.001-3.722c.382-1.431.57-1.908 1.814-1.908H24V.551h-4.34c-2.146 0-2.576.86-3.053 2.815l-1.145 4.246c-.384 1.286-.673 1.907-1.435 2.384Zm-4.007 4.008h4.007V9.996H10.02v4.008ZM0 23.449h4.39c2.1 0 2.529-.907 3.053-2.815l1.146-4.246c.383-1.239.668-1.907 1.431-2.384H6.967c-2.194 0-3.007.86-3.531 2.67l-1.001 3.722c-.383 1.431-.524 1.907-1.814 1.907H0v1.146Zm19.65 0h4.343v-1.146h-.622c-1.239 0-1.431-.476-1.814-1.907l-1.001-3.722c-.524-1.814-1.286-2.67-3.483-2.67h-3.046c.762.477 1.041 1.098 1.424 2.384l1.145 4.246c.477 1.955.907 2.815 3.054 2.815Z"
            fill="var(--teyrin-brand-monogram-mixpanel)"
          />
        </svg>
      );

    case "monday":
      return (
        <svg {...svgProps} viewBox="0 0 256 156">
          <path
            d="M31.85 153.49C20.32 153.51 9.68 147.34 3.99 137.32c-5.61-9.95-5.28-22.19.87-31.82L62.23 15.4C68.21 5.55 79.03-.33 90.56.01c11.51.28 21.99 6.73 27.41 16.9 5.35 10.11 4.68 22.28-1.73 31.77L58.9 138.78c-5.91 9.21-16.12 14.76-27.05 14.71Z"
            fill="var(--teyrin-brand-monogram-monday)"
          />
          <path
            d="M130.26 153.49c-11.57 0-22.22-6.19-27.81-16.13-5.6-9.93-5.26-22.13.87-31.74l57.26-89.89C166.48 5.73 177.33-.28 188.93.01c11.67.26 22.24 6.78 27.59 17 5.31 10.21 4.53 22.45-2.07 31.92l-57.25 89.89c-5.89 9.17-16.05 14.7-26.94 14.67Z"
            fill="var(--teyrin-brand-google-yellow)"
          />
          <ellipse
            cx="226.47"
            cy="125.32"
            fill="var(--teyrin-brand-figma-green)"
            rx="29.54"
            ry="28.92"
          />
        </svg>
      );

    case "neon":
      return (
        <svg {...svgProps}>
          <path
            d="M24 0V24l-9.365-8.045V24H0V0ZM2.942 21.087h8.751V9.563l9.365 8.204V2.919L2.942 2.914Z"
            fill="var(--teyrin-brand-monogram-neon)"
          />
        </svg>
      );

    case "pipedrive":
      return (
        <svg {...svgProps}>
          <rect
            fill="var(--teyrin-brand-monogram-pipedrive)"
            height="21"
            rx="6"
            width="21"
            x="1.5"
            y="1.5"
          />
          <path
            d="M12.35 6.4c-1.52 0-2.62.66-3.16 1.56v-1.3H6.7V18.4h2.58v-4.24c.56.78 1.62 1.38 3.07 1.38 2.52 0 4.45-1.92 4.45-4.58 0-2.64-1.93-4.56-4.45-4.56Zm-.57 6.9c-1.38 0-2.48-1-2.48-2.34s1.1-2.34 2.48-2.34c1.42 0 2.42 1 2.42 2.34s-1 2.34-2.42 2.34Z"
            fill="var(--teyrin-brand-monogram-ink)"
          />
        </svg>
      );

    case "posthog":
      return (
        <svg {...svgProps}>
          <path
            d="M9.854 14.5 5 9.647.854 5.5A.5.5 0 0 0 0 5.854V8.44a.5.5 0 0 0 .146.353L5 13.647l.147.146L9.854 18.5l.146.147v-.049c.065.03.134.049.207.049h2.586a.5.5 0 0 0 .353-.854L9.854 14.5zm0-5-4-4a.487.487 0 0 0-.409-.144.515.515 0 0 0-.356.21.493.493 0 0 0-.089.288V8.44a.5.5 0 0 0 .147.353l9 9a.5.5 0 0 0 .853-.354v-2.585a.5.5 0 0 0-.146-.354l-5-5zm1-4a.5.5 0 0 0-.854.354V8.44a.5.5 0 0 0 .147.353l4 4a.5.5 0 0 0 .853-.354V9.854a.5.5 0 0 0-.146-.354l-4-4zm12.647 11.515a3.863 3.863 0 0 1-2.232-1.1l-4.708-4.707a.5.5 0 0 0-.854.354v6.585a.5.5 0 0 0 .5.5H23.5a.5.5 0 0 0 .5-.5v-.6c0-.276-.225-.497-.499-.532zm-5.394.032a.8.8 0 1 1 0-1.6.8.8 0 0 1 0 1.6zM.854 15.5a.5.5 0 0 0-.854.354v2.293a.5.5 0 0 0 .5.5h2.293c.222 0 .39-.135.462-.309a.493.493 0 0 0-.109-.545L.854 15.501zM5 14.647.854 10.5a.5.5 0 0 0-.854.353v2.586a.5.5 0 0 0 .146.353L4.854 18.5l.146.147h2.793a.5.5 0 0 0 .353-.854L5 14.647z"
            fill="var(--teyrin-brand-monogram-posthog)"
          />
        </svg>
      );

    case "prisma":
      return (
        <svg {...svgProps}>
          <path
            d="M21.8068 18.2848L13.5528.7565c-.207-.4382-.639-.7273-1.1286-.7541-.5023-.0293-.9523.213-1.2062.6253L2.266 15.1271c-.2773.4518-.2718 1.0091.0158 1.4555l4.3759 6.7786c.2608.4046.7127.6388 1.1823.6388.1332 0 .267-.0188.3987-.0577l12.7019-3.7568c.3891-.1151.7072-.3904.8737-.7553s.1633-.7828-.0075-1.1454zm-1.8481.7519L9.1814 22.2242c-.3292.0975-.6448-.1873-.5756-.5194l3.8501-18.4386c.072-.3448.5486-.3996.699-.0803l7.1288 15.138c.1344.2856-.019.6224-.325.7128z"
            fill="currentColor"
          />
        </svg>
      );

    case "webflow":
      return (
        <svg {...svgProps}>
          <path
            d="m24 4.515-7.658 14.97H9.149l3.205-6.204h-.144C9.566 16.713 5.621 18.973 0 19.485v-6.118s3.596-.213 5.71-2.435H0V4.515h6.417v5.278l.144-.001 2.622-5.277h4.854v5.244h.144l2.72-5.244H24Z"
            fill="var(--teyrin-brand-monogram-webflow)"
          />
        </svg>
      );

    case "wix":
      return (
        <svg {...svgProps}>
          <path
            d="m0 7.354 2.113 9.292h.801a1.54 1.54 0 0 0 1.506-1.218l1.351-6.34a.171.171 0 0 1 .167-.137c.08 0 .15.058.167.137l1.352 6.34a1.54 1.54 0 0 0 1.506 1.218h.805l2.113-9.292h-.565c-.62 0-1.159.43-1.296 1.035l-1.26 5.545-1.106-5.176a1.76 1.76 0 0 0-2.19-1.324c-.639.176-1.113.716-1.251 1.365l-1.094 5.127-1.26-5.537A1.33 1.33 0 0 0 .563 7.354H0zm13.992 0a.951.951 0 0 0-.951.95v8.342h.635a.952.952 0 0 0 .951-.95V7.353h-.635zm1.778 0 3.158 4.66-3.14 4.632h1.325c.368 0 .712-.181.918-.486l1.756-2.59a.12.12 0 0 1 .197 0l1.754 2.59c.206.305.55.486.918.486h1.326l-3.14-4.632L24 7.354h-1.326c-.368 0-.712.181-.918.486l-1.772 2.617a.12.12 0 0 1-.197 0L18.014 7.84a1.108 1.108 0 0 0-.918-.486H15.77z"
            fill="currentColor"
          />
        </svg>
      );

    case "zapier":
      return (
        <svg {...svgProps}>
          <path
            d="M4.157 0A4.151 4.151 0 0 0 0 4.161v15.678A4.151 4.151 0 0 0 4.157 24h15.682A4.152 4.152 0 0 0 24 19.839V4.161A4.152 4.152 0 0 0 19.839 0H4.157Zm10.61 8.761h.03a.577.577 0 0 1 .23.038.585.585 0 0 1 .201.124.63.63 0 0 1 .162.431.612.612 0 0 1-.162.435.58.58 0 0 1-.201.128.58.58 0 0 1-.23.042.529.529 0 0 1-.235-.042.585.585 0 0 1-.332-.328.559.559 0 0 1-.038-.235.613.613 0 0 1 .17-.431.59.59 0 0 1 .405-.162Zm2.853 1.572c.03.004.061.004.095.004.325-.011.646.064.937.219.238.144.431.355.552.609.128.279.189.582.185.888v.193a2 2 0 0 1 0 .219h-2.498c.003.227.075.45.204.642a.78.78 0 0 0 .646.265.714.714 0 0 0 .484-.136.642.642 0 0 0 .23-.318l.915.257a1.398 1.398 0 0 1-.28.537c-.14.159-.321.284-.521.355a2.234 2.234 0 0 1-.836.136 1.923 1.923 0 0 1-1.001-.245 1.618 1.618 0 0 1-.665-.703 2.221 2.221 0 0 1-.227-1.036 1.95 1.95 0 0 1 .48-1.398 1.9 1.9 0 0 1 1.3-.488Zm-9.607.023c.162.004.325.026.48.079.207.065.4.174.563.314.26.302.393.692.366 1.088v2.276H8.53l-.109-.711h-.065c-.064.163-.155.31-.272.439a1.122 1.122 0 0 1-.374.264 1.023 1.023 0 0 1-.453.083 1.334 1.334 0 0 1-.866-.264.965.965 0 0 1-.329-.801.993.993 0 0 1 .076-.431 1.02 1.02 0 0 1 .242-.363 1.478 1.478 0 0 1 1.043-.303h.952v-.181a.696.696 0 0 0-.136-.454.553.553 0 0 0-.438-.154.695.695 0 0 0-.378.086.48.48 0 0 0-.193.254l-.99-.144a1.26 1.26 0 0 1 .257-.563c.14-.174.321-.302.533-.378.261-.091.54-.136.82-.129.053-.003.106-.007.163-.007Zm4.384.007c.174 0 .347.038.506.114.182.083.34.211.458.374.257.423.377.911.351 1.406a2.53 2.53 0 0 1-.355 1.448 1.148 1.148 0 0 1-1.009.517c-.204 0-.401-.045-.582-.136a1.052 1.052 0 0 1-.48-.457 1.298 1.298 0 0 1-.114-.234h-.045l.004 1.784h-1.059v-4.713h.904l.117.805h.057c.068-.208.177-.401.328-.56a1.129 1.129 0 0 1 .843-.344h.076v-.004Zm7.559.084h.903l.113.805h.053a1.37 1.37 0 0 1 .235-.484.813.813 0 0 1 .313-.242.82.82 0 0 1 .39-.076h.234v1.051h-.401a.662.662 0 0 0-.313.008.623.623 0 0 0-.272.155.663.663 0 0 0-.174.26.683.683 0 0 0-.027.314v1.875h-1.054v-3.666Zm-17.515.003h3.262v.896L3.73 13.104l.034.113h1.973l.042.9H2.4v-.9l1.931-1.754-.045-.117H2.441v-.896Zm11.815 0h1.055v3.659h-1.055V10.45Zm3.443.684.019.016a.69.69 0 0 0-.351.045.756.756 0 0 0-.287.204c-.11.155-.174.336-.189.522h1.545c-.034-.526-.257-.787-.74-.787h.003Zm-5.718.163c-.026 0-.057 0-.083.004a.78.78 0 0 0-.31.053.746.746 0 0 0-.257.189 1.016 1.016 0 0 0-.204.695v.064c-.015.257.057.507.204.711a.634.634 0 0 0 .253.196.638.638 0 0 0 .314.061.644.644 0 0 0 .578-.265c.14-.223.204-.48.189-.74a1.216 1.216 0 0 0-.181-.711.677.677 0 0 0-.503-.257Zm-4.509 1.266a.464.464 0 0 0-.268.102.373.373 0 0 0-.114.276c0 .053.008.106.027.155a.375.375 0 0 0 .087.132.576.576 0 0 0 .397.11v.004a.863.863 0 0 0 .563-.182.573.573 0 0 0 .211-.457v-.14h-.903Z"
            fill="var(--teyrin-brand-monogram-zapier)"
          />
        </svg>
      );

    case "teyrin":
      return <TeyrinRibbonMark className={className} size={size} />;

    default:
      return (
        <svg {...svgProps}>
          <path
            d="M13.85 0a4.16 4.16 0 0 0-2.95 1.217L1.456 10.66a.835.835 0 0 0 0 1.18.835.835 0 0 0 1.18 0l9.442-9.442a2.49 2.49 0 0 1 3.541 0 2.49 2.49 0 0 1 0 3.541L8.59 12.97l-.1.1a.835.835 0 0 0 0 1.18.835.835 0 0 0 1.18 0l.1-.098 7.03-7.034a2.49 2.49 0 0 1 3.542 0l.049.05a2.49 2.49 0 0 1 0 3.54l-8.54 8.54a1.96 1.96 0 0 0 0 2.755l1.753 1.753a.835.835 0 0 0 1.18 0 .835.835 0 0 0 0-1.18l-1.753-1.753a.266.266 0 0 1 0-.394l8.54-8.54a4.185 4.185 0 0 0 0-5.9l-.05-.05a4.16 4.16 0 0 0-2.95-1.218c-.2 0-.401.02-.6.048a4.17 4.17 0 0 0-1.17-3.552A4.16 4.16 0 0 0 13.85 0m0 3.333a.84.84 0 0 0-.59.245L6.275 10.56a4.186 4.186 0 0 0 0 5.902 4.186 4.186 0 0 0 5.902 0L19.16 9.48a.835.835 0 0 0 0-1.18.835.835 0 0 0-1.18 0l-6.985 6.984a2.49 2.49 0 0 1-3.54 0 2.49 2.49 0 0 1 0-3.54l6.983-6.985a.835.835 0 0 0 0-1.18.84.84 0 0 0-.59-.245"
            fill="currentColor"
          />
        </svg>
      );
  }
}
