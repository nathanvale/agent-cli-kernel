const standardErrorKeys = new Set([
  "name",
  "message",
  "stack",
  "line",
  "column",
  "sourceURL",
  "originalLine",
  "originalColumn",
]);

export function errorSnapshot(error: unknown) {
  if (!(error instanceof Error)) {
    const extraProperties: string[] = [];
    return {
      refused: true,
      message: String(error),
      extraProperties,
      serializedError: JSON.stringify(error),
    };
  }
  const extra: Record<string, unknown> = {};
  Object.setPrototypeOf(extra, null);
  for (const key of Reflect.ownKeys(error)) {
    const name = String(key);
    if (standardErrorKeys.has(name)) continue;
    extra[name] = Reflect.get(error, key);
  }
  return {
    refused: true,
    message: error.message,
    extraProperties: Object.keys(extra),
    serializedError: JSON.stringify(extra),
  };
}
