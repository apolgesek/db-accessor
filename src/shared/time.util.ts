export const DAY_MS = 86_400_000;

export function getTimeBucket(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 7);
}
