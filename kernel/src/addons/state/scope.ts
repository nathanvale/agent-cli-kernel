import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { inspectHostPath } from "./rooted-store.ts";

export type ResourceDeclaration =
  | {
      readonly resource: string;
      readonly path: string;
      readonly key?: never;
      readonly filesystemRoot?: boolean;
    }
  | {
      readonly resource: string;
      readonly key: string;
      readonly path?: never;
      readonly filesystemRoot?: boolean;
    };
export type ScopeDeclaration =
  | {
      readonly resources: readonly ResourceDeclaration[];
      readonly invariants?: readonly string[];
    }
  | { readonly unknown: true };

export type CanonicalScope = {
  readonly resources: readonly (ResourceDeclaration & {
    readonly keys: readonly string[];
  })[];
  readonly invariants: readonly string[];
  readonly unknown: boolean;
  readonly keys: readonly string[];
};

export type FilesystemRootTarget = {
  readonly resource: string;
  readonly path: string;
};

const unknownScope: CanonicalScope = Object.freeze({
  resources: Object.freeze([]),
  invariants: Object.freeze([]),
  unknown: true,
  keys: Object.freeze([]),
});

function fold(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

function pathKeys(path: string, depth = 0): readonly string[] | undefined {
  if (!isAbsolute(path) || depth > 32 || path.includes("\0")) return undefined;
  const target = resolve(path);
  const inspected = inspectHostPath(target);
  if (inspected.kind === "existing")
    return [
      `inode:${inspected.self.dev}:${inspected.self.ino}`,
      `name:${inspected.parent.dev}:${inspected.parent.ino}/${fold(basename(inspected.realPath))}`,
    ];
  if (inspected.kind === "failed") return undefined;
  if (inspected.kind === "link") return pathKeys(inspected.target, depth + 1);
  return missingKeys(target, depth);
}

function missingKeys(
  target: string,
  depth: number,
): readonly string[] | undefined {
  const rest: string[] = [];
  let current = target;
  for (;;) {
    const parent = dirname(current);
    rest.unshift(basename(current));
    if (parent === current) return undefined;
    const inspected = inspectHostPath(parent);
    if (inspected.kind === "existing")
      return [
        `name:${inspected.self.dev}:${inspected.self.ino}/${rest.map(fold).join(sep)}`,
      ];
    if (inspected.kind === "failed") return undefined;
    if (inspected.kind === "link")
      return pathKeys(join(inspected.target, ...rest), depth + 1);
    current = parent;
  }
}

const textPattern = /^[\p{L}\p{N}._:/@+-]{1,256}$/u;

type FilesystemRootMarkResult =
  | { readonly ok: true; readonly marked: boolean }
  | { readonly ok: false };

function parseFilesystemRootMark(
  value: unknown,
  target: unknown,
): FilesystemRootMarkResult {
  if (value === undefined || value === false)
    return { ok: true, marked: false };
  if (value !== true) return { ok: false };
  if (
    typeof target !== "string" ||
    !isAbsolute(target) ||
    target.includes("\0")
  )
    return { ok: false };
  return { ok: true, marked: true };
}

export function scopeDeclarationProblem(
  declaration: ScopeDeclaration,
): "declaration" | undefined {
  if ("unknown" in declaration) return undefined;
  for (const item of declaration.resources) {
    const raw: unknown = item;
    if (typeof raw !== "object" || raw === null) continue;
    const mark: unknown = Reflect.get(raw, "filesystemRoot");
    const target = item.path !== undefined ? item.path : item.key;
    if (!parseFilesystemRootMark(mark, target).ok) return "declaration";
  }
  return undefined;
}

function resourceKeys(
  item: ResourceDeclaration,
): CanonicalScope["resources"][number] | undefined {
  if (!textPattern.test(item.resource)) return undefined;
  const mark = item.filesystemRoot === true ? { filesystemRoot: true } : {};
  if (item.path !== undefined) {
    const keys = pathKeys(item.path);
    return keys
      ? { resource: item.resource, path: item.path, ...mark, keys }
      : undefined;
  }
  return textPattern.test(item.key)
    ? {
        resource: item.resource,
        key: item.key,
        ...mark,
        keys: [`key:${item.key}`],
      }
    : undefined;
}

export function canonicalise(declaration: ScopeDeclaration): CanonicalScope {
  if ("unknown" in declaration || declaration.resources.length === 0)
    return unknownScope;
  const resources = declaration.resources.map(resourceKeys);
  const invariants = [...new Set(declaration.invariants ?? [])].sort();
  const known = resources.flatMap((item) => (item ? [item] : []));
  if (
    known.length !== resources.length ||
    !invariants.every((name) => textPattern.test(name))
  )
    return unknownScope;
  const all = new Set([
    ...known.flatMap((item) => item.keys),
    ...invariants.map((name) => `invariant:${name}`),
  ]);
  return {
    resources: known,
    invariants,
    unknown: false,
    keys: [...all].sort(),
  };
}

export type PlainResource =
  | {
      readonly kind: "path";
      readonly resource: string;
      readonly path: string;
      readonly filesystemRoot?: true;
    }
  | {
      readonly kind: "key";
      readonly resource: string;
      readonly key: string;
      readonly filesystemRoot?: true;
    };

export type PlainScope =
  | { readonly kind: "unknown" }
  | { readonly kind: "invalid-mark" }
  | {
      readonly kind: "known";
      readonly resources: readonly PlainResource[];
      readonly invariants: readonly string[];
    };

const plainUnknownScope: PlainScope = Object.freeze({ kind: "unknown" });
const plainInvalidMarkScope: PlainScope = Object.freeze({
  kind: "invalid-mark",
});
const emptyStrings: readonly string[] = Object.freeze([]);

type OwnRead = { readonly present: boolean; readonly value: unknown };

type CachedRead = {
  ownPresent?: boolean;
  ownValue?: unknown;
  anyResolved?: boolean;
  anyValue?: unknown;
};

export type OnceReader = {
  readonly own: (
    source: object,
    key: string,
  ) => { readonly present: boolean; readonly value: unknown };
  readonly field: (source: object, key: string) => unknown;
  readonly anyOnce: (source: object, key: string) => unknown;
  readonly length: (source: readonly unknown[]) => number;
  readonly keys: (source: object) => readonly string[];
  readonly recordOwn: (
    source: object,
    key: string,
    present: boolean,
    value: unknown,
  ) => void;
};

export function createOnceReader(): OnceReader {
  const fields = new Map<object, Map<string, CachedRead>>();
  const lengths = new Map<object, number>();
  const keyLists = new Map<object, readonly string[]>();

  const slot = (source: object): Map<string, CachedRead> => {
    let table = fields.get(source);
    if (!table) {
      table = new Map<string, CachedRead>();
      fields.set(source, table);
    }
    return table;
  };

  const own = (source: object, key: string): OwnRead => {
    const table = slot(source);
    const cached = table.get(key);
    if (cached?.ownPresent !== undefined)
      return { present: cached.ownPresent, value: cached.ownValue };
    if (Object.hasOwn(source, key)) {
      const value: unknown = cached?.anyResolved
        ? cached.anyValue
        : Reflect.get(source, key);
      table.set(key, {
        ownPresent: true,
        ownValue: value,
        anyResolved: true,
        anyValue: value,
      });
      return { present: true, value };
    }
    const next: CachedRead = cached
      ? { ...cached, ownPresent: false, ownValue: undefined }
      : { ownPresent: false, ownValue: undefined };
    table.set(key, next);
    return { present: false, value: undefined };
  };

  const anyOnce = (source: object, key: string): unknown => {
    const table = slot(source);
    const cached = table.get(key);
    if (cached?.anyResolved) return cached.anyValue;
    const value: unknown = Reflect.get(source, key);
    const next: CachedRead = cached
      ? { ...cached, anyResolved: true, anyValue: value }
      : { anyResolved: true, anyValue: value };
    table.set(key, next);
    return value;
  };

  return {
    own,
    field: (source, key) => own(source, key).value,
    anyOnce,
    length: (source) => {
      const cached = lengths.get(source);
      if (cached !== undefined) return cached;
      const value = source.length;
      lengths.set(source, value);
      return value;
    },
    keys: (source) => {
      const cached = keyLists.get(source);
      if (cached) return cached;
      const value = Object.keys(source);
      keyLists.set(source, value);
      return value;
    },
    recordOwn: (source, key, present, value) => {
      const table = slot(source);
      const cached = table.get(key);
      table.set(
        key,
        present
          ? {
              ownPresent: true,
              ownValue: value,
              anyResolved: true,
              anyValue: value,
            }
          : cached
            ? { ...cached, ownPresent: false, ownValue: undefined }
            : { ownPresent: false, ownValue: undefined },
      );
    },
  };
}

type PlainResourceParse =
  | { readonly kind: "resource"; readonly value: PlainResource }
  | { readonly kind: "invalid-mark" }
  | { readonly kind: "unknown" };

function parsePlainResource(
  raw: object,
  reader: OnceReader,
): PlainResourceParse {
  const resource = reader.field(raw, "resource");
  const pathEntry = reader.own(raw, "path");
  const keyEntry = reader.own(raw, "key");
  const markEntry = reader.own(raw, "filesystemRoot");
  const target =
    pathEntry.present && !keyEntry.present
      ? pathEntry.value
      : keyEntry.present && !pathEntry.present
        ? keyEntry.value
        : undefined;
  const mark = parseFilesystemRootMark(
    markEntry.present ? markEntry.value : undefined,
    target,
  );
  if (!mark.ok) return { kind: "invalid-mark" };
  if (typeof resource !== "string") return { kind: "unknown" };
  if (pathEntry.present === keyEntry.present) return { kind: "unknown" };
  const markField = mark.marked ? { filesystemRoot: true as const } : {};
  if (pathEntry.present) {
    return typeof pathEntry.value === "string"
      ? {
          kind: "resource",
          value: Object.freeze({
            kind: "path",
            resource,
            path: pathEntry.value,
            ...markField,
          }),
        }
      : { kind: "unknown" };
  }
  return typeof keyEntry.value === "string"
    ? {
        kind: "resource",
        value: Object.freeze({
          kind: "key",
          resource,
          key: keyEntry.value,
          ...markField,
        }),
      }
    : { kind: "unknown" };
}

function readPlainResource(
  raw: unknown,
  reader: OnceReader,
  cache: Map<object, PlainResourceParse>,
): PlainResourceParse {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return { kind: "unknown" };
  const cached = cache.get(raw);
  if (cached !== undefined) return cached;
  const parsed = parsePlainResource(raw, reader);
  cache.set(raw, parsed);
  return parsed;
}

type PlainResourcesRead =
  | { readonly kind: "resources"; readonly value: readonly PlainResource[] }
  | { readonly kind: "invalid-mark" }
  | { readonly kind: "unknown" };

function readPlainResources(
  rawResources: unknown,
  reader: OnceReader,
): PlainResourcesRead {
  if (!Array.isArray(rawResources)) return { kind: "unknown" };
  const length = reader.length(rawResources);
  if (length === 0) return { kind: "unknown" };
  const cache = new Map<object, PlainResourceParse>();
  const resources: PlainResource[] = [];
  for (let index = 0; index < length; index += 1) {
    const item = readPlainResource(
      reader.field(rawResources, String(index)),
      reader,
      cache,
    );
    if (item.kind === "invalid-mark") return { kind: "invalid-mark" };
    if (item.kind === "unknown") return { kind: "unknown" };
    resources.push(item.value);
  }
  return { kind: "resources", value: Object.freeze(resources) };
}

export function readPlainStrings(
  raw: unknown,
  reader: OnceReader,
): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  const length = reader.length(raw);
  for (let index = 0; index < length; index += 1) {
    const item = reader.field(raw, String(index));
    if (typeof item !== "string") return undefined;
    out.push(item);
  }
  return Object.freeze(out);
}

export function readPlainScope(raw: unknown, reader: OnceReader): PlainScope {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return plainUnknownScope;
  if (reader.field(raw, "unknown") === true) return plainUnknownScope;
  const resources = readPlainResources(reader.field(raw, "resources"), reader);
  if (resources.kind === "invalid-mark") return plainInvalidMarkScope;
  if (resources.kind === "unknown") return plainUnknownScope;
  const rawInvariants = reader.field(raw, "invariants");
  const invariants =
    rawInvariants === undefined
      ? emptyStrings
      : readPlainStrings(rawInvariants, reader);
  if (invariants === undefined) return plainUnknownScope;
  return Object.freeze({
    kind: "known",
    resources: resources.value,
    invariants,
  });
}

function plainResourceKeys(
  item: PlainResource,
): CanonicalScope["resources"][number] | undefined {
  if (!textPattern.test(item.resource)) return undefined;
  const mark =
    item.filesystemRoot === true ? { filesystemRoot: true as const } : {};
  if (item.kind === "path") {
    const keys = pathKeys(item.path);
    return keys
      ? Object.freeze({
          resource: item.resource,
          path: item.path,
          ...mark,
          keys: Object.freeze([...keys]),
        })
      : undefined;
  }
  return textPattern.test(item.key)
    ? Object.freeze({
        resource: item.resource,
        key: item.key,
        ...mark,
        keys: Object.freeze([`key:${item.key}`]),
      })
    : undefined;
}

export function canonicalisePlain(plain: PlainScope): CanonicalScope {
  if (plain.kind !== "known" || plain.resources.length === 0)
    return unknownScope;
  const resources = plain.resources.map(plainResourceKeys);
  const invariants = Object.freeze([...new Set(plain.invariants)].sort());
  const known = resources.flatMap((item) => (item ? [item] : []));
  if (
    known.length !== resources.length ||
    !invariants.every((name) => textPattern.test(name))
  )
    return unknownScope;
  const all = new Set([
    ...known.flatMap((item) => item.keys),
    ...invariants.map((name) => `invariant:${name}`),
  ]);
  return Object.freeze({
    resources: Object.freeze(known),
    invariants,
    unknown: false,
    keys: Object.freeze([...all].sort()),
  });
}

export function filesystemRootTargets(
  scope: CanonicalScope,
): readonly FilesystemRootTarget[] | undefined {
  if (
    scope.unknown ||
    scope.resources.length === 0 ||
    scope.invariants.length > 0
  )
    return undefined;
  const targets: FilesystemRootTarget[] = [];
  for (const item of scope.resources) {
    if (item.filesystemRoot !== true) return undefined;
    const targetPath = item.path !== undefined ? item.path : item.key;
    if (!isAbsolute(targetPath) || targetPath.includes("\0")) return undefined;
    targets.push({ resource: item.resource, path: targetPath });
  }
  return targets;
}

export function currentKeys(
  scope: CanonicalScope,
): readonly string[] | undefined {
  if (scope.unknown) return undefined;
  const all = new Set(scope.keys);
  for (const item of scope.resources) {
    if (item.path === undefined) continue;
    const fresh = pathKeys(item.path);
    if (!fresh) return undefined;
    fresh.forEach((key) => all.add(key));
  }
  return [...all].sort();
}

export function conflicts(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (left === undefined || right === undefined) return true;
  const set = new Set(left);
  return right.some((key) => set.has(key));
}

function declaredResourceToken(
  item: CanonicalScope["resources"][number],
): string | undefined {
  if (item.key !== undefined && item.path === undefined)
    return JSON.stringify(["key", item.resource, item.key]);
  if (item.path !== undefined && item.key === undefined)
    return JSON.stringify(["path", item.resource, resolve(item.path)]);
  return undefined;
}

function declaredScopeTokens(
  scope: CanonicalScope,
): ReadonlySet<string> | undefined {
  if (scope.unknown || scope.resources.length === 0) return undefined;
  const tokens = new Set<string>();
  for (const item of scope.resources) {
    const token = declaredResourceToken(item);
    if (token === undefined) return undefined;
    tokens.add(token);
  }
  for (const invariant of scope.invariants)
    tokens.add(JSON.stringify(["invariant", invariant]));
  return tokens;
}

export function coversDeclaredResources(
  superset: CanonicalScope,
  subset: CanonicalScope,
): boolean {
  const wider = declaredScopeTokens(superset);
  const narrower = declaredScopeTokens(subset);
  if (!wider || !narrower || narrower.size === 0) return false;
  for (const token of narrower) if (!wider.has(token)) return false;
  return true;
}
