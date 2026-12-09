import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

// Interface: Which invocation inputs are secret (DIAG-12). Option names take the next
// token or `--name=value`; file options name a file whose contents are
// secret; environment names are variables whose values are secret.
export type SecretSources = {
  readonly options?: readonly string[];
  readonly fileOptions?: readonly string[];
  readonly environment?: readonly string[];
};

export const redactedMarker = "[REDACTED]";

const secretFileBytes = 65_536;

function closeDescriptor(descriptor: number): void {
  try {
    closeSync(descriptor);
  } catch {
    return;
  }
}

export function nullPrototypeRecord<V = unknown>(): Record<string, V> {
  const result: Record<string, V> = {};
  Object.setPrototypeOf(result, null);
  return result;
}

export function ownProperty<T extends object, K extends keyof T>(
  record: T,
  key: K,
): T[K] | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function ownStrings(items: readonly string[] | undefined): readonly string[] {
  if (!Array.isArray(items)) return [];
  const result: string[] = [];
  const { length } = items;
  for (let index = 0; index < length; index += 1) {
    if (!Object.hasOwn(items, index)) continue;
    const item: unknown = items[index];
    if (typeof item === "string") result.push(item);
  }
  return result;
}

function ownArgv(items: unknown): readonly (string | undefined)[] {
  if (!Array.isArray(items)) return [];
  const { length } = items;
  const result: (string | undefined)[] = Array.from({ length });
  for (let index = 0; index < length; index += 1) {
    if (!Object.hasOwn(items, index)) continue;
    const item: unknown = items[index];
    if (typeof item === "string") result[index] = item;
  }
  return result;
}

function optionValues(
  argv: readonly (string | undefined)[],
  names: readonly string[],
): string[] {
  if (names.length === 0) return [];
  const values: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) continue;
    const next = argv[index + 1];
    for (const name of names) {
      if (token === name && next !== undefined) values.push(next);
      else if (token.startsWith(`${name}=`))
        values.push(token.slice(name.length + 1));
    }
  }
  return values;
}

function fileSecret(path: string): string[] | undefined {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.size > secretFileBytes) return undefined;
    const buffer = new Uint8Array(info.size);
    let filled = 0;
    while (filled < info.size) {
      const read = readSync(
        descriptor,
        buffer,
        filled,
        info.size - filled,
        filled,
      );
      if (read <= 0) return undefined;
      filled += read;
    }
    const text = new TextDecoder().decode(buffer);
    return [text, text.trim()];
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) closeDescriptor(descriptor);
  }
}

export type SecretInputSnapshot = {
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly argv: readonly (string | undefined)[];
  readonly secrets: {
    readonly options: readonly string[];
    readonly fileOptions: readonly string[];
    readonly environment: readonly string[];
  };
};

export function snapshotSecretInput(input: {
  readonly environment?:
    | Readonly<Record<string, string | undefined>>
    | undefined;
  readonly argv?: unknown;
  readonly secrets?: SecretSources | undefined;
}): SecretInputSnapshot {
  const environment = ownProperty(input, "environment");
  const argv = ownArgv(ownProperty(input, "argv"));
  const sources = ownProperty(input, "secrets");
  const fileOptions = sources
    ? [...new Set(ownStrings(ownProperty(sources, "fileOptions")))]
    : [];
  const options = sources
    ? [...new Set(ownStrings(ownProperty(sources, "options")))]
    : [];
  const environmentNames = sources
    ? [...new Set(ownStrings(ownProperty(sources, "environment")))]
    : [];
  const environmentSnapshot = nullPrototypeRecord<string | undefined>();
  for (const name of environmentNames) {
    if (environment === undefined || !Object.hasOwn(environment, name))
      continue;
    const value = environment[name];
    if (typeof value === "string") environmentSnapshot[name] = value;
  }
  return {
    environment: environmentSnapshot,
    argv,
    secrets: { options, fileOptions, environment: environmentNames },
  };
}

export function secretValues(input: {
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly argv?: readonly (string | undefined)[] | undefined;
  readonly secrets?: SecretSources | undefined;
}): string[] | undefined {
  const snapshot = snapshotSecretInput(input);
  const files = optionValues(snapshot.argv, snapshot.secrets.fileOptions).map(
    fileSecret,
  );
  if (files.some((contents) => contents === undefined)) return undefined;
  return [
    ...optionValues(snapshot.argv, snapshot.secrets.options),
    ...files.flatMap((contents) => contents ?? []),
    ...snapshot.secrets.environment.flatMap((name) => {
      const value = snapshot.environment[name];
      return value !== undefined ? [value] : [];
    }),
  ].filter((value) => value.length > 0);
}

export function forms(secrets: readonly string[]): readonly string[] {
  const all = new Set<string>();
  for (const secret of secrets)
    if (secret.length > 0) {
      all.add(secret);
      all.add(JSON.stringify(secret).slice(1, -1));
    }
  return [...all].sort((a, b) => b.length - a.length);
}

export function conceal(text: string, secretForms: readonly string[]): string {
  let result = text;
  for (const form of secretForms)
    result = result.split(form).join(redactedMarker);
  return result;
}
