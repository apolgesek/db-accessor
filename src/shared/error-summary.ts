// What to log about a caught error: its name and where it was thrown. The message is left out: it can quote record
// keys or form data, as JSON.parse errors do.
export function errorSummary(err: unknown): { reason: string; stack: string[] } {
  if (!(err instanceof Error)) return { reason: typeof err, stack: [] };

  return { reason: err.name, stack: (err.stack ?? '').split('\n').filter((line) => /^\s+at /.test(line)) };
}
