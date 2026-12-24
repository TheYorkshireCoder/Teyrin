import type { ReactNode } from "react";

import "../../styles/pages.css";

/** One setting: what it is, a line of help, and its control on the right. */
export function SettingRow({
  children,
  detail,
  heading = false,
  id,
  title,
}: {
  readonly children?: ReactNode;
  readonly detail?: ReactNode;
  /** The first row of a card names the card. */
  readonly heading?: boolean;
  readonly id?: string;
  readonly title: ReactNode;
}) {
  const Title = heading ? "h2" : "h3";
  return (
    <div className="setting-row">
      <div className="setting-row__text">
        <Title id={id}>{title}</Title>
        {detail && <p>{detail}</p>}
      </div>
      {children && <div className="setting-row__control">{children}</div>}
    </div>
  );
}
