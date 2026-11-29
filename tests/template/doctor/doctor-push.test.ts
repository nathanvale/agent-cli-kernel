import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type Finding,
  doctor,
  pushTransport,
} from "../../../scripts/doctor.ts";
import {
  stubGit,
  underEnvironment,
  underEnvironmentAsync,
  writeToolchain,
} from "../../support/doctor-fixture.ts";
import { ownedFolders, write } from "../../support/fixture-files.ts";
import { git, gitEnv, initRepository } from "../../support/git-fixture.ts";

const folder = ownedFolders();
const pushTestTimeout = 20_000;
const doctorIntegrationTimeout = 25_000;

function repository(): string {
  const root = folder("doctor-push-");
  initRepository(root);
  return root;
}

function pushOf(
  root: string,
  extraEnv: Readonly<Record<string, string>> = {},
): Finding {
  return underEnvironment(
    {
      ...gitEnv,
      GIT_CEILING_DIRECTORIES: dirname(root),
      ...extraEnv,
    },
    () => pushTransport(root),
  );
}

describe("doctor push transport check", () => {
  test(
    "warns on an scp-form SSH origin URL and repairs to HTTPS without the user",
    () => {
      const root = repository();
      git(
        root,
        "remote",
        "add",
        "origin",
        "git@github.com:nathanvale/agent-cli-kernel.git",
      );

      const result = pushOf(root);

      expect(result).toEqual({
        status: "WARN",
        check: "push",
        detail:
          "origin pushes over SSH, which can drop while the pre-push fault replay runs. Repair: git remote set-url --push origin https://github.com/nathanvale/agent-cli-kernel.git",
      });
      expect(result.detail).not.toContain("git@");

      git(
        root,
        "remote",
        "set-url",
        "origin",
        "deploy@git.example.org:team/sub/repo.git",
      );
      const customHost = pushOf(root);

      expect(customHost).toEqual({
        status: "WARN",
        check: "push",
        detail:
          "origin pushes over SSH, which can drop while the pre-push fault replay runs. Repair: git remote set-url --push origin https://git.example.org/team/sub/repo.git",
      });
      expect(customHost.detail).not.toContain("deploy@");
    },
    pushTestTimeout,
  );

  test(
    "warns on an ssh:// origin URL with user and port and drops both in the repair URL",
    () => {
      const root = repository();
      git(
        root,
        "remote",
        "add",
        "origin",
        "ssh://git@git.example.org:2222/team/repo.git",
      );

      const result = pushOf(root);

      expect(result).toEqual({
        status: "WARN",
        check: "push",
        detail:
          "origin pushes over SSH, which can drop while the pre-push fault replay runs. Repair: git remote set-url --push origin https://git.example.org/team/repo.git",
      });
      expect(result.detail).not.toContain("git@");
      expect(result.detail).not.toContain(":2222");
    },
    pushTestTimeout,
  );

  test(
    "warns on a git+ssh:// origin URL and repairs to HTTPS",
    () => {
      const root = repository();
      git(
        root,
        "remote",
        "add",
        "origin",
        "git+ssh://git@github.com/nathanvale/agent-cli-kernel.git",
      );

      expect(pushOf(root)).toEqual({
        status: "WARN",
        check: "push",
        detail:
          "origin pushes over SSH, which can drop while the pre-push fault replay runs. Repair: git remote set-url --push origin https://github.com/nathanvale/agent-cli-kernel.git",
      });
    },
    pushTestTimeout,
  );

  test(
    "passes on an HTTPS origin URL",
    () => {
      const root = repository();
      git(
        root,
        "remote",
        "add",
        "origin",
        "https://github.com/nathanvale/agent-cli-kernel.git",
      );

      expect(pushOf(root)).toEqual({
        status: "ok",
        check: "push",
        detail: "origin pushes over HTTPS.",
      });
    },
    pushTestTimeout,
  );

  test(
    "passes when origin pushurl is HTTPS even though fetch url is SSH",
    () => {
      const root = repository();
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

      expect(pushOf(root)).toEqual({
        status: "ok",
        check: "push",
        detail: "origin pushes over HTTPS.",
      });
    },
    pushTestTimeout,
  );

  test(
    "warns when origin pushurl is SSH even though fetch url is HTTPS",
    () => {
      const root = repository();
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

      expect(pushOf(root)).toEqual({
        status: "WARN",
        check: "push",
        detail:
          "origin pushes over SSH, which can drop while the pre-push fault replay runs. Repair: git remote set-url --push origin https://github.com/nathanvale/agent-cli-kernel.git",
      });
    },
    pushTestTimeout,
  );

  test(
    "passes when the repository has no origin remote",
    () => {
      const root = repository();

      expect(pushOf(root)).toEqual({
        status: "ok",
        check: "push",
        detail: "no origin push URL to check.",
      });
    },
    pushTestTimeout,
  );

  test(
    "passes when the directory is not a git repository",
    () => {
      const root = folder("doctor-push-");

      expect(pushOf(root)).toEqual({
        status: "ok",
        check: "push",
        detail: "no origin push URL to check.",
      });
    },
    pushTestTimeout,
  );

  test(
    "passes on a non-SSH push URL such as DISABLED",
    () => {
      const root = repository();
      git(
        root,
        "remote",
        "add",
        "origin",
        "https://github.com/nathanvale/agent-cli-kernel.git",
      );
      git(root, "remote", "set-url", "--push", "origin", "DISABLED");

      expect(pushOf(root)).toEqual({
        status: "ok",
        check: "push",
        detail: "origin pushes over a local path.",
      });
    },
    pushTestTimeout,
  );

  test("warns without failing when git remote get-url times out", () => {
    const root = repository();
    const started = performance.now();
    const result = pushOf(
      root,
      stubGit(folder, "exec sleep 10", "doctor-push-git-"),
    );
    expect(performance.now() - started).toBeLessThan(6_000);

    expect(result).toEqual({
      status: "WARN",
      check: "push",
      detail: "git remote get-url --push origin timed out after 4000 ms.",
    });
  }, 15_000);

  test(
    "warns without crashing when git cannot start",
    () => {
      const root = repository();
      const emptyBin = folder("doctor-push-no-git-");
      const result = pushOf(root, { PATH: emptyBin });

      expect(result.status).toBe("WARN");
      expect(result.check).toBe("push");
      expect(result.detail).toStartWith("git could not start (");
      expect(result.detail).toEndWith(
        "), so the origin push URL could not be checked.",
      );
    },
    pushTestTimeout,
  );

  test(
    "warns with git's reason when the repository configuration cannot be read",
    () => {
      const root = repository();
      writeFileSync(join(root, ".git/config"), "[core\nbroken", { flag: "a" });
      const result = pushOf(root);

      expect(result.status).toBe("WARN");
      expect(result.check).toBe("push");
      expect(result.detail).toStartWith(
        "git remote get-url --push origin exited 128 (fatal: bad config line",
      );
      expect(result.detail).toEndWith(
        "), so the origin push URL could not be checked.",
      );
    },
    pushTestTimeout,
  );

  test(
    "doctor prints the push warning line and still passes",
    async () => {
      const root = repository();
      write(
        root,
        "package.json",
        JSON.stringify({ packageManager: `bun@${Bun.version}` }),
      );
      writeToolchain(root);
      git(
        root,
        "remote",
        "add",
        "origin",
        "git@github.com:nathanvale/agent-cli-kernel.git",
      );

      let output = "";
      const originalWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = (chunk: string | Uint8Array) => {
        output +=
          typeof chunk === "string"
            ? chunk
            : Buffer.from(chunk).toString("utf8");
        return true;
      };
      let passed: boolean;
      try {
        passed = await underEnvironmentAsync(
          {
            ...gitEnv,
            GIT_CEILING_DIRECTORIES: dirname(root),
            DOCTOR_STEP_SECONDS: "4",
          },
          () => doctor(root),
        );
      } finally {
        process.stdout.write = originalWrite;
      }

      expect(passed).toBe(true);
      expect(output.split("\n")).toContain(
        "WARN push: origin pushes over SSH, which can drop while the pre-push fault replay runs. Repair: git remote set-url --push origin https://github.com/nathanvale/agent-cli-kernel.git",
      );
    },
    doctorIntegrationTimeout,
  );
});
