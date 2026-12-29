import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { ESLint } from "eslint";
import { syntaxLinter } from "../../support/syntax-lint.ts";
import { caseTest } from "./harness.ts";

const root = resolve(import.meta.dir, "../../..");
const source = resolve(root, "kernel/src");
const eslint = new ESLint({ cwd: root });
const syntax = syntaxLinter(root);
let probeRoot = "";
let probes = "";
beforeAll(async () => {
  probeRoot = await mkdtemp(`${source}/state-seam-probes-`);
  probes = resolve(probeRoot, "handlers");
  await mkdir(probes);
  await writeFile(`${probes}/host.ts`, "export {};\n");
});
afterAll(async () => {
  await rm(probeRoot, { recursive: true, force: true });
});

type Rule = "state" | "kernel" | "ffi";
const wording: Record<Rule, string> = {
  state: "state add-on",
  kernel: "Code outside the kernel",
  ffi: "bun:ffi",
};

async function messages(
  text: string,
  filePath: string,
  linter = eslint,
): Promise<readonly { ruleId: string | null; message: string }[]> {
  const [result] = await linter.lintText(text, { filePath });
  return result?.messages ?? [];
}

async function banned(
  text: string,
  rule: Rule = "state",
  filePath = `${probes}/host.ts`,
): Promise<boolean> {
  return (await messages(text, filePath, syntax)).some(
    (message) =>
      (message.ruleId === "no-restricted-imports" ||
        message.ruleId === "no-restricted-syntax") &&
      message.message.includes(wording[rule]),
  );
}

caseTest("Q01.d-host-cannot-import-test-seams", async () => {
  const state = "../../addons/state";
  expect(
    await banned(
      `import { stateAddonWithTestSeams } from "${state}/fixture.ts";\nvoid stateAddonWithTestSeams;\n`,
    ),
  ).toBe(true);
  expect(
    await banned(
      `import { install } from "${state}/install.ts";\nvoid install;\n`,
    ),
  ).toBe(true);
  expect(
    await banned(
      `import { resolveQualification } from "${state}/qualification.ts";\nvoid resolveQualification;\n`,
    ),
  ).toBe(true);
  expect(
    await banned(`export const load = () => import("${state}/fixture.ts");\n`),
  ).toBe(true);
  expect(
    await banned(
      `import { stateAddon } from "${state}/index.ts";\nvoid stateAddon;\n`,
    ),
  ).toBe(false);
});

caseTest("Q01.e-host-cannot-reach-seams-by-other-spellings", async () => {
  const spellings = (target: string, sibling: string): string[] => [
    `const target = "${target}";\nexport const load = () => import(target);\n`,
    `export const load = () => import(\`${target}\`);\n`,
    `import { createRequire } from "node:module";\nexport const load = () => createRequire(import.meta.url)("${target}");\n`,
    `export const load = () => import.meta.require("${target}");\n`,
    `export { stateAddonWithTestSeams } from "${target.replace("/addons/", "/addons//")}";\n`,
    `export { stateAddonWithTestSeams } from "${target.replace("/addons/", "/addons/./")}";\n`,
    `export { stateAddonWithTestSeams } from "${sibling}";\n`,
  ];
  const programs = resolve(source, "addons/programs/index.ts");
  const state = spellings(
    "../../addons/state/fixture.ts",
    "../state/fixture.ts",
  );
  state.push(
    `import { install } from "../state/install.ts";\nvoid install;\n`,
    `export { stateAddonWithTestSeams } from "./../state/fixture.ts";\n`,
    `import { install } from "./../state/install.ts";\nvoid install;\n`,
    `export const load = () => import("./../state/fixture.ts");\n`,
  );
  for (const [index, text] of state.entries())
    expect({
      index,
      banned: await banned(text, "state", index >= 6 ? programs : undefined),
    }).toEqual({ index, banned: true });
  const diagnostics = resolve(source, "addons/diagnostics/index.ts");
  for (const [index, text] of state.slice(6).entries())
    expect({
      index,
      banned: await banned(text, "state", diagnostics),
    }).toEqual({ index, banned: true });
  const kernelTexts = [
    `const target = "../../kernel/state-seam.ts";\nexport const load = () => import(target);\n`,
    "export const load = () => import(`../../kernel/state-seam.ts`);\n",
    `export * from "../../kernel//state-seam.ts";\n`,
    `export * from "../../kernel/./state-seam.ts";\n`,
  ];
  for (const [index, text] of kernelTexts.entries()) {
    expect({ index, banned: await banned(text, "kernel") }).toEqual({
      index,
      banned: true,
    });
  }
  expect(
    await banned(
      `import { stateAddon } from "../../addons/state/index.ts";\nvoid stateAddon;\n`,
    ),
  ).toBe(false);
});

caseTest("Q01.f-foreign-call-confined-to-linux-route", async () => {
  const routes = [
    resolve(source, "addons/state/linux-flock.ts"),
    resolve(source, "addons/state/darwin-system.ts"),
  ];
  const elsewhere = [
    `${probes}/host.ts`,
    resolve(source, "addons/state/coordination.ts"),
    resolve(source, "addons/state/install.ts"),
    resolve(source, "addons/state/qualification.ts"),
    resolve(source, "addons/programs/index.ts"),
    resolve(source, "addons/diagnostics/index.ts"),
    resolve(source, "kernel/index.ts"),
  ];
  const statically = `import { dlopen } from "bun:ffi";\nvoid dlopen;\n`;
  const dynamically = `export const load = () => import("bun:ffi");\n`;
  for (const filePath of elsewhere) {
    expect({
      filePath,
      banned: await banned(statically, "ffi", filePath),
    }).toEqual({ filePath, banned: true });
    expect({
      filePath,
      banned: await banned(dynamically, "ffi", filePath),
    }).toEqual({ filePath, banned: true });
  }
  for (const route of routes) {
    expect(await eslint.isPathIgnored(route)).toBe(false);
    expect(await banned(statically, "ffi", route)).toBe(false);
    expect(
      (
        await messages(
          `import { spawn } from "node:child_process";\nvoid spawn;\n`,
          route,
        )
      ).some((message) => message.ruleId === "no-restricted-imports"),
    ).toBe(true);
    expect(
      await banned(
        `export * from "../../kernel/state-seam.ts";\n`,
        "kernel",
        route,
      ),
    ).toBe(true);
    expect(
      await banned(
        `export const load = () => import("./../state/fixture.ts");\n`,
        "state",
        route,
      ),
    ).toBe(true);
    const [committed] = await eslint.lintFiles([route]);
    expect(committed?.errorCount).toBe(0);
  }
});

test("linux-broker lint exemptions stay confined to linux-broker-ffi.ts and linux-broker-socket.ts", async () => {
  const brokerFfi = resolve(source, "shared/linux-broker-ffi.ts");
  const brokerSocket = resolve(source, "shared/linux-broker-socket.ts");
  const brokerProcess = resolve(source, "shared/linux-broker-process.ts");
  const errorCode = resolve(source, "shared/error-code.ts");
  const staticFfi = `import { dlopen } from "bun:ffi";\nvoid dlopen;\n`;
  const dynamicFfi = `export const load = () => import("bun:ffi");\n`;
  const bunListen = `export const run = () => Bun.listen({ unix: "/tmp/x.sock", socket: { data() {} } });\n`;
  const bunConnect = `export const run = () => Bun.connect({ unix: "/tmp/x.sock", socket: { data() {} } });\n`;

  expect(await banned(staticFfi, "ffi", brokerFfi)).toBe(false);
  expect(await banned(staticFfi, "ffi", brokerSocket)).toBe(true);
  expect(await banned(dynamicFfi, "ffi", brokerSocket)).toBe(true);
  expect(await banned(staticFfi, "ffi", brokerProcess)).toBe(true);
  expect(await banned(staticFfi, "ffi", errorCode)).toBe(true);

  const hasProcessReachError = async (
    text: string,
    filePath: string,
  ): Promise<boolean> =>
    (await messages(text, filePath, syntax)).some(
      (message) => message.ruleId === "repository/no-process-reach",
    );

  expect(await hasProcessReachError(bunListen, brokerSocket)).toBe(false);
  expect(await hasProcessReachError(bunConnect, brokerSocket)).toBe(false);
  expect(
    await hasProcessReachError(
      `export const readSecret = () => Bun.secrets.get({ service: "s", name: "n" });\n`,
      brokerSocket,
    ),
  ).toBe(true);

  for (const filePath of [
    brokerFfi,
    brokerProcess,
    errorCode,
    `${probes}/host.ts`,
  ]) {
    expect({
      filePath,
      listenBanned: await hasProcessReachError(bunListen, filePath),
      connectBanned: await hasProcessReachError(bunConnect, filePath),
    }).toEqual({
      filePath,
      listenBanned: true,
      connectBanned: true,
    });
  }
}, 15_000);

test("file-lock lint exemptions stay confined to file-lock.ts", async () => {
  const fileLock = resolve(source, "shared/file-lock.ts");
  const fileLockEntry = resolve(source, "shared/file-lock-entry.ts");
  const errorCode = resolve(source, "shared/error-code.ts");
  const staticFfi = `import { dlopen } from "bun:ffi";\nvoid dlopen;\n`;
  const dynamicFfi = `export const load = () => import("bun:ffi");\n`;
  const qualificationImport = `import { resolveQualification } from "../addons/state/qualification.ts";\nvoid resolveQualification;\n`;
  const dynamicQualificationImport = `export const load = () => import("../addons/state/qualification.ts");\n`;
  const fixtureImport = `import { stateAddonWithTestSeams } from "../addons/state/fixture.ts";\nvoid stateAddonWithTestSeams;\n`;
  const installImport = `import { install } from "../addons/state/install.ts";\nvoid install;\n`;

  expect(await banned(staticFfi, "ffi", fileLock)).toBe(false);
  expect(await banned(qualificationImport, "state", fileLock)).toBe(true);
  expect(await banned(dynamicQualificationImport, "state", fileLock)).toBe(
    true,
  );
  expect(await banned(fixtureImport, "state", fileLock)).toBe(true);
  expect(await banned(installImport, "state", fileLock)).toBe(true);

  expect(await banned(staticFfi, "ffi", fileLockEntry)).toBe(true);
  expect(await banned(dynamicFfi, "ffi", fileLockEntry)).toBe(true);
  expect(await banned(qualificationImport, "state", fileLockEntry)).toBe(true);
  expect(await banned(qualificationImport, "state", errorCode)).toBe(true);

  for (const filePath of [fileLock, fileLockEntry]) {
    const [committed] = await eslint.lintFiles([filePath]);
    expect(committed?.errorCount).toBe(0);
  }
}, 15_000);
