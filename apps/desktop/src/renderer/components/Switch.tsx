import "../styles/pages.css";

/** An on/off switch, for settings that take effect at once. */
export function Switch({
  checked,
  disabled = false,
  label,
  onChange,
}: {
  readonly checked: boolean;
  readonly disabled?: boolean;
  /** Said by screen readers; the visible text sits beside the switch. */
  readonly label: string;
  readonly onChange: (checked: boolean) => void;
}) {
  return (
    <button
      aria-checked={checked}
      aria-label={label}
      className="switch"
      disabled={disabled}
      onClick={() => onChange(!checked)}
      role="switch"
      type="button"
    >
      <span className="switch__thumb" />
    </button>
  );
}
