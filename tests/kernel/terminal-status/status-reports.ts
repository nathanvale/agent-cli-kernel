const escape = String.fromCharCode(0x1b);
const bell = String.fromCharCode(0x07);
const opening = `${escape}]7501;`;
const terminator = `${escape}\\`;
const keyPattern = /^[a-z]{1,16}$/;
const plainValuePattern = /^[A-Za-z0-9_.,+/=-]*$/;
const appPattern = /^[A-Za-z0-9_.+-]{1,32}$/;
const segmentPattern = /^[A-Za-z0-9_.+-]{1,32}$/;
const idSegmentLimit = 8;
const idLimitBytes = 128;
const base64Pattern =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const encodedKeys = new Set(["msg", "title"]);
const decodedLimits: Readonly<Record<string, number>> = {
  msg: 2048,
  title: 192,
};
const reportLimit = 4096;
const encoder = new TextEncoder();
const strictDecoder = new TextDecoder("utf-8", { fatal: true });

export type ParsedStatusReport = Readonly<Record<string, string>>;

function decoded(key: string, value: string, report: string): string {
  if (!base64Pattern.test(value))
    throw new Error(
      `OSC 7501 ${key} is not base64: ${JSON.stringify(report)}.`,
    );
  const bytes = Buffer.from(value, "base64");
  const limit = decodedLimits[key] ?? 0;
  if (bytes.byteLength > limit)
    throw new Error(
      `OSC 7501 ${key} decodes to ${String(bytes.byteLength)} bytes, over ${String(limit)}.`,
    );
  return strictDecoder.decode(bytes);
}

function fieldOf(pair: string): readonly [key: string, value: string] {
  const at = pair.indexOf("=");
  const key = pair.slice(0, at);
  const value = pair.slice(at + 1);
  if (at < 0 || !keyPattern.test(key))
    throw new Error(`OSC 7501 field ${JSON.stringify(pair)} is not key=value.`);
  if (!plainValuePattern.test(value))
    throw new Error(
      `OSC 7501 ${key} value ${JSON.stringify(value)} is not plain.`,
    );
  return [key, value];
}

function parsedReport(body: string, report: string): ParsedStatusReport {
  const fields: Record<string, string> = {};
  for (const [key, value] of body.split(":").map(fieldOf)) {
    if (Object.hasOwn(fields, key))
      throw new Error(
        `OSC 7501 report repeats ${key}: ${JSON.stringify(report)}.`,
      );
    fields[key] = encodedKeys.has(key) ? decoded(key, value, report) : value;
  }
  const app = fields.app;
  if (app !== undefined && !appPattern.test(app))
    throw new Error(
      `OSC 7501 app ${JSON.stringify(app)} breaks the app grammar.`,
    );
  const id = fields.id;
  if (id !== undefined) checkId(id);
  return fields;
}

function checkId(id: string): void {
  const segments = id.split("/");
  if (
    segments.length > idSegmentLimit ||
    encoder.encode(id).byteLength > idLimitBytes ||
    !segments.every((segment) => segmentPattern.test(segment))
  )
    throw new Error(`OSC 7501 id ${JSON.stringify(id)} breaks the id grammar.`);
}

export function statusReportsIn(output: string): readonly ParsedStatusReport[] {
  const reports: ParsedStatusReport[] = [];
  let from = output.indexOf(opening);
  while (from >= 0) {
    const end = output.indexOf(terminator, from + opening.length);
    const next = output.indexOf(opening, from + opening.length);
    if (end < 0 || (next >= 0 && next < end))
      throw new Error(
        `OSC 7501 report at ${String(from)} has no ESC \\ terminator.`,
      );
    const report = output.slice(from, end + terminator.length);
    const body = output.slice(from + opening.length, end);
    if (body.includes(bell) || body.includes(escape))
      throw new Error(
        `OSC 7501 report ${JSON.stringify(report)} holds BEL or ESC.`,
      );
    if (encoder.encode(report).byteLength > reportLimit)
      throw new Error(`OSC 7501 report is over ${String(reportLimit)} bytes.`);
    reports.push(parsedReport(body, report));
    from = output.indexOf(opening, end + terminator.length);
  }
  return reports;
}

export function osc7501Count(output: string): number {
  return output.split("]7501").length - 1;
}

export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}
