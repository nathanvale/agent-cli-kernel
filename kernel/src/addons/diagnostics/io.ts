import { closeSync, fstatSync, openSync, write, writeSync } from "node:fs";

export type DiagnosticsIo = {
  readonly open: (path: string, flags: number, mode: number) => number;
  readonly write: (descriptor: number, bytes: Uint8Array) => Promise<number>;
  readonly writeSync?: (descriptor: number, bytes: Uint8Array) => number;
  readonly size: (descriptor: number) => number;
  readonly close: (descriptor: number) => void;
};

export const nodeIo: DiagnosticsIo = {
  open: (path, flags, mode) => openSync(path, flags, mode),
  write: (descriptor, bytes) =>
    new Promise((resolve, reject) => {
      write(descriptor, bytes, 0, bytes.length, null, (error, written) => {
        if (error) reject(error);
        else resolve(written);
      });
    }),
  writeSync: (descriptor, bytes) =>
    writeSync(descriptor, bytes, 0, bytes.length),
  size: (descriptor) => fstatSync(descriptor).size,
  close: (descriptor) => {
    closeSync(descriptor);
  },
};
