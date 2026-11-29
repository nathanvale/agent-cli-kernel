import { describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Finding, doctor } from "../../../scripts/doctor.ts";
import { ownedFolders, write } from "../../support/fixture-files.ts";
import { git, gitEnv, initRepository } from "../../support/git-fixture.ts";

const folder = ownedFolders();

function readyProject(): string {
  const root = folder("doctor-push-");
  write(
    root,
    "package.json",
    JSON.stringify({ packageManager: `bun@${Bun.version}` }),
  );
  write(
    root,
    "node_modules/typescript-eslint/package.json",
    '{"name":"typescript-eslint","main":"index.js"}',
  );
  write(
    root,
    "node_modules/typescript-eslint/index.js",
    "module.exports = {};",
  );
  write(
    root,
    "node_modules/typescript/package.json",
    '{"name":"typescript","version":"6.0.2","main":"index.js"}',
  );
  write(
    root,
    "node_modules/typescript/index.js",
    'module.exports = { version: "6.0.2" };',
  );
  write(
    root,
    "node_modules/@typescript/native/package.json",
    '{"version":"7.1.0-beta"}',
  );
  write(
    root,
    "node_modules/fallow-type-aware/package.json",
    '{"name":"fallow-type-aware","version":"3.43.2"}',
  );
  write(
    root,
    "node_modules/fallow-type-aware/node_modules/typescript/package.json",
    '{"version":"7.0.2"}',
  );
  write(
    root,
    "node_modules/.bin/tsc",
    "#!/bin/sh\necho 'Version 7.1.0-beta'\n",
  );
  chmodSync(join(root, "node_modules/.bin/tsc"), 0o755);
  write(
    root,
    "node_modules/.bin/fallow",
    '#!/bin/sh\necho \'{"status":"pass","checks":[]}\'\n',
  );
  chmodSync(join(root, "node_modules/.bin/fallow"), 0o755);
  return root;
}

function stubGit(script: string): Record<string, string> {
  const bin = folder("doctor-push-git-");
  writeFileSync(join(bin, "git"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return { PATH: `${bin}:${process.env.PATH ?? ""}` };
}

type CapturedDoctor = {
  readonly passed: boolean;
  readonly findings: readonly Finding[];
};

function parseFindings(output: string): Finding[] {
  const findings: Finding[] = [];
  for (const line of output.split("\n")) {
    const match = /^(ok|FAIL|WARN) ([^:]+): (.*)$/.exec(line);
    if (match === null) continue;
    const [, status, check, detail] = match;
    if (
      (status === "ok" || status === "FAIL" || status === "WARN") &&
      check !== undefined &&
      detail !== undefined
    )
      findings.push({ status, check, detail });
  }
  return findings;
}

function pushCheck(findings: readonly Finding[]): Finding {
  const found = findings.find((finding) => finding.check === "push");
  if (found === undefined) throw new Error("doctor output has no push check.");
  return found;
}

async function runDoctor(
  root: string,
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<CapturedDoctor> {
  const overrides: Readonly<Record<string, string>> = {
    ...gitEnv,
    GIT_CEILING_DIRECTORIES: dirname(root),
    ...extraEnv,
  };
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  let output = "";
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk: string | Uint8Array) => {
    output +=
      typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  };
  try {
    const passed = await doctor(root);
    return { passed, findings: parseFindings(output) };
  } finally {
    process.stdout.write = originalWrite;
    for (const [key, previous] of saved)
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
  }
}

describe("doctor push transport check", () => {
  test("warns on an scp-form SSH origin URL and repairs to HTTPS without the user", async () => {
    const root = readyProject();
    initRepository(root);
    git(
      root,
      "remote",
      "add",
      "origin",
      "git@github.com:nathanvale/agent-cli-kernel.git",
    );

    const report = await runDoctor(root);
    const result = pushCheck(report.findings);

    expect(report.passed).toBe(true);
    expect(result.status).toBe("WARN");
    expect(result.detail).toBe(
      "origin pushes over SSH, which can drop while the pre-push fault replay runs. Repair: git remote set-url --push origin https://github.com/nathanvale/agent-cli-kernel.git",
    );
    expect(result.detail).not.toContain("git@");

    git(
      root,
      "remote",
      "set-url",
      "origin",
      "deploy@git.example.org:team/sub/repo.git",
    );
    const customHost = pushCheck((await runDoctor(root)).findings);

    expect(customHost.status).toBe("WARN");
    expect(customHost.detail).toBe(
      "origin pushes over SSH, which can drop while the pre-push fault replay runs. Repair: git remote set-url --push origin https://git.example.org/team/sub/repo.git",
    );
    expect(customHost.detail).not.toContain("deploy@");
  });

  test("warns on an ssh:// origin URL with user and port and drops both in the repair URL", async () => {
    const root = readyProject();
    initRepository(root);
    git(
      root,
      "remote",
      "add",
      "origin",
      "ssh://git@git.example.org:2222/team/repo.git",
    );

    const report = await runDoctor(root);
    const result = pushCheck(report.findings);

    expect(report.passed).toBe(true);
    expect(result.status).toBe("WARN");
    expect(result.detail).toBe(
      "origin pushes over SSH, which can drop while the pre-push fault replay runs. Repair: git remote set-url --push origin https://git.example.org/team/repo.git",
    );
    expect(result.detail).not.toContain("git@");
    expect(result.detail).not.toContain(":2222");
  });

  test("warns on a git+ssh:// origin URL and repairs to HTTPS", async () => {
    const root = readyProject();
    initRepository(root);
    git(
      root,
      "remote",
      "add",
      "origin",
      "git+ssh://git@github.com/nathanvale/agent-cli-kernel.git",
    );

    const report = await runDoctor(root);
    const result = pushCheck(report.findings);

    expect(report.passed).toBe(true);
    expect(result.status).toBe("WARN");
    expect(result.detail).toBe(
      "origin pushes over SSH, which can drop while the pre-push fault replay runs. Repair: git remote set-url --push origin https://github.com/nathanvale/agent-cli-kernel.git",
    );
  });

  test("passes on an HTTPS origin URL", async () => {
    const root = readyProject();
    initRepository(root);
    git(
      root,
      "remote",
      "add",
      "origin",
      "https://github.com/nathanvale/agent-cli-kernel.git",
    );

    const report = await runDoctor(root);
    const result = pushCheck(report.findings);

    expect(report.passed).toBe(true);
    expect(result.status).toBe("ok");
    expect(result.detail).toBe("origin pushes over HTTPS.");
  });

  test("passes when origin pushurl is HTTPS even though fetch url is SSH", async () => {
    const root = readyProject();
    initRepository(root);
    git(
      root,
      "remote",
      "add",
      "origin",
      "git@github.com:nathanvale/agent-cli-kernel.git",
    );
    git(
      root,
      "remote",
      "set-url",
      "--push",
      "origin",
      "https://github.com/nathanvale/agent-cli-kernel.git",
    );

    const report = await runDoctor(root);
    const result = pushCheck(report.findings);

    expect(report.passed).toBe(true);
    expect(result.status).toBe("ok");
    expect(result.detail).toBe("origin pushes over HTTPS.");
  });

  test("warns when origin pushurl is SSH even though fetch url is HTTPS", async () => {
    const root = readyProject();
    initRepository(root);
    git(
      root,
      "remote",
      "add",
      "origin",
      "https://github.com/nathanvale/agent-cli-kernel.git",
    );
    git(
      root,
      "remote",
      "set-url",
      "--push",
      "origin",
      "git@github.com:nathanvale/agent-cli-kernel.git",
    );

    const report = await runDoctor(root);
    const result = pushCheck(report.findings);

    expect(report.passed).toBe(true);
    expect(result.status).toBe("WARN");
    expect(result.detail).toBe(
      "origin pushes over SSH, which can drop while the pre-push fault replay runs. Repair: git remote set-url --push origin https://github.com/nathanvale/agent-cli-kernel.git",
    );
  });

  test("passes when the repository has no origin remote", async () => {
    const root = readyProject();
    initRepository(root);

    const report = await runDoctor(root);
    const result = pushCheck(report.findings);

    expect(report.passed).toBe(true);
    expect(result.status).toBe("ok");
    expect(result.detail).toBe("no origin push URL to check.");
  });

  test("passes when the directory is not a git repository", async () => {
    const root = readyProject();

    const report = await runDoctor(root, {
      GIT_CEILING_DIRECTORIES: dirname(root),
    });
    const result = pushCheck(report.findings);

    expect(report.passed).toBe(true);
    expect(result.status).toBe("ok");
    expect(result.detail).toBe("no origin push URL to check.");
  });

  test("passes on a non-SSH push URL such as DISABLED", async () => {
    const root = readyProject();
    initRepository(root);
    git(
      root,
      "remote",
      "add",
      "origin",
      "https://github.com/nathanvale/agent-cli-kernel.git",
    );
    git(root, "remote", "set-url", "--push", "origin", "DISABLED");

    const report = await runDoctor(root);
    const result = pushCheck(report.findings);

    expect(report.passed).toBe(true);
    expect(result.status).toBe("ok");
    expect(result.detail).toBe("origin pushes over a local path.");
  });

  test("warns without failing when git remote get-url times out", async () => {
    const root = readyProject();
    initRepository(root);
    const started = performance.now();
    const report = await runDoctor(root, stubGit("exec sleep 10"));
    expect(performance.now() - started).toBeLessThan(6_000);
    const result = pushCheck(report.findings);

    expect(report.passed).toBe(true);
    expect(result.status).toBe("WARN");
    expect(result.detail).toBe(
      "git remote get-url --push origin timed out after 4000 ms.",
    );
  }, 15_000);
});
