export type StableJsonValue =
  | boolean
  | null
  | number
  | string
  | readonly StableJsonValue[]
  | { readonly [key: string]: StableJsonValue };

export function stableJson(
  value: unknown,
  space: number | undefined = undefined,
): string {
  return JSON.stringify(sortValue(value), undefined, space);
}

function sortValue(value: unknown): StableJsonValue {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, sortValue(child)]),
    );
  }
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return value;
  }
  return "[UNSUPPORTED]";
}
