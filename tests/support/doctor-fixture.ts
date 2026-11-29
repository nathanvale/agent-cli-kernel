import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { write } from "./fixture-files.ts";

export type FallowCheck = {
  readonly id: string;
  readonly status: string;
  readonly message: string;
  readonly remediation?: {
    readonly command: string;
    readonly cwd: string;
    readonly mutating: boolean;
  };
};

export type FallowDoctorReport = {
  readonly status: string;
  readonly checks: readonly FallowCheck[];
};

export const readyFallowReport: FallowDoctorReport = {
  status: "pass",
  checks: [],
};

function installedToolchain(lintVersion = "6.0.2"): Record<string, string> {
  return {
    "node_modules/typescript-eslint/package.json":
      '{"name":"typescript-eslint","main":"index.js"}',
    "node_modules/typescript-eslint/index.js": "module.exports = {};",
    "node_modules/typescript/package.json": `{"name":"typescript","version":"${lintVersion}","main":"index.js"}`,
    "node_modules/typescript/index.js": `module.exports = { version: "${lintVersion}" };`,
    "node_modules/@typescript/native/package.json": '{"version":"7.1.0-beta"}',
    "node_modules/fallow-type-aware/package.json":
      '{"name":"fallow-type-aware","version":"3.43.2"}',
    "node_modules/fallow-type-aware/node_modules/typescript/package.json":
      '{"version":"7.0.2"}',
    "node_modules/.bin/tsc": "#!/bin/sh\necho 'Version 7.1.0-beta'\n",
  };
}

export function fallowDoctor(
  report: FallowDoctorReport | string,
  exitCode = 0,
): string {
  const body = typeof report === "string" ? report : JSON.stringify(report);
  return `#!/bin/sh\ncat <<'REPORT'\n${body}\nREPORT\nexit ${exitCode}\n`;
}

export function writeToolchain(
  root: string,
  lintVersion = "6.0.2",
  fallow: string | null = fallowDoctor(readyFallowReport),
): void {
  const files =
    fallow === null
      ? installedToolchain(lintVersion)
      : {
          ...installedToolchain(lintVersion),
          "node_modules/.bin/fallow": fallow,
        };
  for (const [path, content] of Object.entries(files))
    write(root, path, content);
  chmodSync(join(root, "node_modules/.bin/tsc"), 0o755);
  if (fallow !== null) chmodSync(join(root, "node_modules/.bin/fallow"), 0o755);
}

function applyEnvironment(
  changes: Readonly<Record<string, string>>,
): () => void {
  const saved = Object.fromEntries(
    Object.keys(changes).map((name) => [name, process.env[name]]),
  );
  for (const [name, value] of Object.entries(changes))
    process.env[name] = value;
  return () => {
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  };
}

export function underEnvironment<T>(
  changes: Readonly<Record<string, string>>,
  body: () => T,
): T {
  const restore = applyEnvironment(changes);
  try {
    return body();
  } finally {
    restore();
  }
}

export async function underEnvironmentAsync<T>(
  changes: Readonly<Record<string, string>>,
  body: () => Promise<T>,
): Promise<T> {
  const restore = applyEnvironment(changes);
  try {
    return await body();
  } finally {
    restore();
  }
}

export function stubGit(
  folder: (prefix: string) => string,
  script: string,
  prefix = "doctor-git-",
): Record<string, string> {
  const bin = folder(prefix);
  writeFileSync(join(bin, "git"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return { PATH: `${bin}:${process.env.PATH ?? ""}` };
}
