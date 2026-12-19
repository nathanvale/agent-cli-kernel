export const movedStateRoot =
  "A state root moved to another machine: no machine identity is recorded (journal version 2 closure design, decision P).";

export type LinuxFilesystem = {
  readonly name: string;
  readonly type: number;
};

export type DarwinFilesystem = {
  readonly name: string;
};

export type LinuxQualificationRow = {
  readonly id: string;
  readonly os: "linux";
  readonly majorRelease: string;
  readonly observedRelease: string;
  readonly filesystem: LinuxFilesystem;
  readonly primitive: string;
  readonly bootIdentitySource: string;
  readonly processIdentity: string;
  readonly namespace: string;
  readonly delegatedWriters: string;
  readonly failureCases: readonly [typeof movedStateRoot, ...string[]];
  readonly evidence: {
    readonly record: string;
    readonly review: {
      readonly session: string;
      readonly date: string;
      readonly record: string;
    };
  };
};

export type DarwinQualificationRow = Omit<
  LinuxQualificationRow,
  "os" | "filesystem"
> & {
  readonly os: "darwin";
  readonly filesystem: DarwinFilesystem;
};

export type CapabilityQualificationRow =
  | LinuxQualificationRow
  | DarwinQualificationRow;

export const capabilityQualificationTable: readonly CapabilityQualificationRow[] =
  Object.freeze([
    {
      id: "linux-7-btrfs",
      os: "linux",
      majorRelease: "7",
      observedRelease: "7.2.12-orbstack-00394-gbecdd6130068",
      filesystem: { name: "btrfs", type: 0x9123683e },
      primitive: "linux flock(LOCK_EX|LOCK_NB) through libc.so.6",
      bootIdentitySource: "/proc/sys/kernel/random/boot_id",
      processIdentity: "boot identity only (journal version 2)",
      namespace:
        "a non-root user (uid 1000) in an OrbStack container; the container machine owns the operating-system kernel and the boot identity",
      delegatedWriters:
        "closure after a delegate start only when every recorded delegate start names a boot identity other than the current one (journal version 2 design part 2 section 5)",
      failureCases: [
        movedStateRoot,
        "A state root shared between containers: one state root belongs to one machine (journal version 2 closure design section 2).",
        "A state root on the container's writable layer (overlay 0x794C7630; journal version 2 closure design section 2), on a bind mount of a folder shared from another system, or on a network mount (journal version 2 design part 2 section 2.1): no row.",
        "A delegated program on the same boot: closure refuses delegate-recorded until the container machine restarts; restarting only the container keeps the boot identity.",
        "Remote work a delegated program started (CMD-14).",
      ],
      evidence: {
        record:
          "tests/kernel/state/capability-qualification/linux-7-btrfs.json",
        review: {
          session: "9ffd3e43-c7c6-476b-9fcf-e45b64ef0f64",
          date: "2026-12-09",
          record:
            "tests/kernel/state/capability-qualification/linux-7-btrfs.review.json",
        },
      },
    },
    {
      id: "darwin-27-apfs",
      os: "darwin",
      majorRelease: "27",
      observedRelease: "27.2.0",
      filesystem: { name: "apfs" },
      primitive: "darwin O_EXLOCK at open",
      bootIdentitySource: "sysctl kern.bootsessionuuid",
      processIdentity: "boot identity only (journal version 2)",
      namespace:
        "a local non-root macOS user on an APFS volume; the Darwin kernel owns the boot session identity",
      delegatedWriters:
        "closure after a delegate start only when every recorded delegate start names a boot identity other than the current one (journal version 2 design part 2 section 5)",
      failureCases: [
        movedStateRoot,
        "A state root on an external volume, a network volume, an iCloud-synced folder, or a folder shared between macOS and a container: no row.",
        "A delegated program on the same boot: closure refuses delegate-recorded until the Mac restarts.",
        "Remote work a delegated program started (CMD-14).",
      ],
      evidence: {
        record:
          "tests/kernel/state/capability-qualification/darwin-27-apfs.json",
        review: {
          session: "9ffd3e43-c7c6-476b-9fcf-e45b64ef0f64",
          date: "2026-12-09",
          record:
            "tests/kernel/state/capability-qualification/darwin-27-apfs.review.json",
        },
      },
    },
    {
      id: "darwin-25-apfs",
      os: "darwin",
      majorRelease: "25",
      observedRelease: "25.6.0",
      filesystem: { name: "apfs" },
      primitive: "darwin O_EXLOCK at open",
      bootIdentitySource: "sysctl kern.bootsessionuuid",
      processIdentity: "boot identity only (journal version 2)",
      namespace:
        "a local non-root macOS user on an APFS volume; the Darwin kernel owns the boot session identity",
      delegatedWriters:
        "closure after a delegate start only when every recorded delegate start names a boot identity other than the current one (journal version 2 design part 2 section 5)",
      failureCases: [
        movedStateRoot,
        "A state root on an external volume, a network volume, an iCloud-synced folder, or a folder shared between macOS and a container: no row.",
        "A delegated program on the same boot: closure refuses delegate-recorded until the Mac restarts.",
        "Remote work a delegated program started (CMD-14).",
      ],
      evidence: {
        record:
          "tests/kernel/state/capability-qualification/darwin-25-apfs.json",
        review: {
          session: "9ffd3e43-c7c6-476b-9fcf-e45b64ef0f64",
          date: "2026-12-09",
          record:
            "tests/kernel/state/capability-qualification/darwin-25-apfs.review.json",
        },
      },
    },
  ]);
