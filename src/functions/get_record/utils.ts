export function toJsonSafe<T>(value: T): unknown {
  if (value instanceof Set) {
    return Array.from(value, toJsonSafe);
  }

  if (Array.isArray(value)) {
    return value.map(toJsonSafe);
  }

  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};

    for (const [key, nestedValue] of Object.entries(value)) {
      result[key] = toJsonSafe(nestedValue);
    }

    return result;
  }

  return value;
}
