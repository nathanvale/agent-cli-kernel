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

function optionValues(
  argv: readonly string[],
  names: readonly string[],
): string[] {
  const values: string[] = [];
  argv.forEach((token, index) => {
    for (const name of names) {
      const next = argv[index + 1];
      if (token === name && next !== undefined) values.push(next);
      else if (token.startsWith(`${name}=`))
        values.push(token.slice(name.length + 1));
    }
  });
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

export function secretValues(input: {
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly argv?: readonly string[];
  readonly secrets?: SecretSources;
}): string[] | undefined {
  const { environment } = input;
  const argv = input.argv ?? [];
  const sources = input.secrets ?? {};
  const files = optionValues(argv, sources.fileOptions ?? []).map(fileSecret);
  if (files.some((contents) => contents === undefined)) return undefined;
  return [
    ...optionValues(argv, sources.options ?? []),
    ...files.flatMap((contents) => contents ?? []),
    ...(sources.environment ?? []).flatMap((name) => {
      if (!Object.hasOwn(environment, name)) return [];
      const value = environment[name];
      return typeof value === "string" ? [value] : [];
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
