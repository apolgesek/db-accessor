// Silences the console and returns what was logged so far. Undone by `jest.restoreAllMocks()`.
export function captureLogs(): () => string {
  const spies = (['log', 'info', 'warn', 'error'] as const).map((level) =>
    jest.spyOn(console, level).mockImplementation(),
  );
  return () => spies.flatMap((spy) => spy.mock.calls.flat().map(String)).join('\n');
}
