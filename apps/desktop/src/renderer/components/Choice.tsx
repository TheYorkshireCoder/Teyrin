/** A few choices side by side, one of them picked. */
export function Choice<Value extends string>({
  label,
  onChange,
  options,
  value,
}: {
  readonly label: string;
  readonly onChange: (value: Value) => void;
  readonly options: readonly (readonly [Value, string])[];
  readonly value: Value;
}) {
  return (
    <div aria-label={label} className="choice" role="group">
      {options.map(([id, text]) => (
        <button
          aria-pressed={value === id}
          key={id}
          onClick={() => onChange(id)}
          type="button"
        >
          {text}
        </button>
      ))}
    </div>
  );
}
