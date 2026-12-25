const stagedReadMilliseconds = 10_000;

function git(
  root: string,
  subject: string,
  args: readonly string[],
  stdin?: Uint8Array,
  milliseconds: number = stagedReadMilliseconds,
): Buffer {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env: process.env,
    stdin: stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: milliseconds,
    killSignal: "SIGKILL",
  });
  if (result.exitedDueToTimeout)
    throw new Error(
      `names check: git ${args.join(" ")} did not exit within ${milliseconds} ms while it read ${subject}. Repair: find what holds git in ${root} (a stale index.lock, a hung hook or a stalled disk), then run the check again.`,
    );
  if (result.exitCode !== 0)
    throw new Error(
      `names check: git ${args.join(" ")} could not read ${subject}. Repair: resolve git's failure and run the check again. ${result.stderr.toString().trim()}`,
    );
  return result.stdout;
}

type Blob = { readonly object: string; readonly text: string };

function incompleteBlob(): Error {
  return new Error(
    "names check: git returned an incomplete staged blob. Repair: restore the git objects and run the check again.",
  );
}

function blobsNamed(
  root: string,
  subject: string,
  names: readonly string[],
  milliseconds?: number,
): (Blob | undefined)[] {
  if (names.length === 0) return [];
  const output = git(
    root,
    subject,
    ["cat-file", "--batch"],
    new TextEncoder().encode(`${names.join("\n")}\n`),
    milliseconds,
  );
  let offset = 0;
  return names.map((name) => {
    const end = output.indexOf(10, offset);
    if (end < offset) throw incompleteBlob();
    const header = output.subarray(offset, end).toString();
    offset = end + 1;
    if (header === `${name} missing`) return undefined;
    const match = /^([0-9a-f]+) blob (\d+)$/.exec(header);
    const size = Number(match?.[2]);
    if (!Number.isSafeInteger(size) || offset + size >= output.length)
      throw incompleteBlob();
    const text = output.subarray(offset, offset + size).toString();
    offset += size + 1;
    return { object: match?.[1] ?? "", text };
  });
}

export function stagedTextsAt(
  root: string,
  paths: readonly string[],
  stagedText: (path: string) => string,
  milliseconds?: number,
): Map<string, string> {
  const batched = paths.filter((path) => !path.includes("\n"));
  const blobs = blobsNamed(
    root,
    "the staged files",
    batched.map((path) => `:${path}`),
    milliseconds,
  );
  const found = new Map(batched.map((path, at) => [path, blobs[at]?.text]));
  return new Map(
    paths.map((path) => [path, found.get(path) ?? stagedText(path)]),
  );
}

export function stagedTexts(
  root: string,
  include: (path: string) => boolean,
): Map<string, string> {
  const subject = "the staged public surface";
  const entries = git(root, subject, ["ls-files", "--stage", "-z"])
    .toString()
    .split("\0")
    .filter(
      (entry) => entry !== "" && include(entry.slice(entry.indexOf("\t") + 1)),
    )
    .map((entry) => {
      const match = /^(100644|100755) ([0-9a-f]+) 0\t([\s\S]+)$/.exec(entry);
      if (match === null)
        throw new Error(
          "names check: the staged public surface has a non-file or unresolved index entry. Repair: resolve the index and stage regular source files.",
        );
      return { object: match[2] ?? "", path: match[3] ?? "" };
    });
  const blobs = blobsNamed(
    root,
    subject,
    entries.map(({ object }) => object),
  );
  return new Map(
    entries.map(({ object, path }, at) => {
      const blob = blobs[at];
      if (blob?.object !== object) throw incompleteBlob();
      return [path, blob.text];
    }),
  );
}
