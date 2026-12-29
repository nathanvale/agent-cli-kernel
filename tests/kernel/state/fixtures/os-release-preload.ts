import { mock } from "bun:test";
import * as os from "node:os";

const orig: typeof os = { ...os };
const planted = process.env.SX_OS_RELEASE;

void mock.module("node:os", () => ({
  ...orig,
  release: () => planted ?? orig.release(),
}));
