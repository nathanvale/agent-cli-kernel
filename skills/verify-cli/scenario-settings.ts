import { readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { at, parsedJson, readRegularFileNoFollow } from "./helper/json.ts";

const settingsSchema = "verify-scenario-settings/1";
const settingsBytesLimit = 1_048_576;
export const ownedVariable = "XDG_STATE_HOME";
const variableName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const scenarioName = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export type ScenarioEntry = {
  readonly name: string;
  readonly file: string;
  readonly target: string;
  readonly environment: Readonly<Record<string, string>>;
};

export type SettingsRead =
  | { readonly kind: "read"; readonly scenarios: readonly ScenarioEntry[] }
  | { readonly kind: "refused"; readonly message: string };

type Entry = Omit<ScenarioEntry, "name" | "file">;

class Refusal extends Error {}

function record(value: unknown): ReadonlyMap<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? new Map(Object.keys(value).map((key) => [key, at(value, key)]))
    : undefined;
}

function refuse(message: string): never {
  throw new Refusal(message);
}

function environmentOf(
  where: string,
  value: unknown,
): Readonly<Record<string, string>> {
  if (value === undefined) return {};
  const given =
    record(value) ?? refuse(`${where}.environment is not an object.`);
  const variables: [string, string][] = [];
  for (const [name, text] of given) {
    if (!variableName.test(name))
      refuse(
        `${where}.environment names ${JSON.stringify(name)}, which is not a variable name.`,
      );
    if (name === ownedVariable)
      refuse(
        `${where}.environment sets ${ownedVariable}, which drive-scenarios sets itself for drive, report and cleanup.`,
      );
    if (typeof text !== "string")
      refuse(`${where}.environment.${name} is not a string.`);
    variables.push([name, text]);
  }
  return Object.fromEntries(variables);
}

function entryOf(name: string, value: unknown): Entry {
  const where = `scenarios.${name}`;
  const given = record(value) ?? refuse(`${where} is not an object.`);
  const unknown = [...given.keys()].find(
    (key) => key !== "target" && key !== "environment",
  );
  if (unknown !== undefined)
    refuse(`${where} has the unknown field ${unknown}.`);
  const target = given.get("target");
  if (typeof target !== "string" || target === "")
    refuse(`${where}.target is not a non-empty string.`);
  return {
    target,
    environment: environmentOf(where, given.get("environment")),
  };
}

function entriesOf(value: unknown): ReadonlyMap<string, Entry> {
  const given = record(value) ?? refuse("The settings are not a JSON object.");
  if (given.get("schema") !== settingsSchema)
    refuse(`The settings' schema is not ${settingsSchema}.`);
  const unknown = [...given.keys()].find(
    (key) => key !== "schema" && key !== "scenarios",
  );
  if (unknown !== undefined)
    refuse(`The settings have the unknown field ${unknown}.`);
  const scenarios =
    record(given.get("scenarios")) ??
    refuse("The settings' scenarios is not an object.");
  return new Map(
    [...scenarios].map(([name, entry]) => [name, entryOf(name, entry)]),
  );
}

function scenarioNames(folder: string): readonly string[] {
  let names: readonly string[];
  try {
    names = readdirSync(folder);
  } catch (error) {
    refuse(
      `The scenario folder ${folder} cannot be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const scenarios = names
    .filter((name) => name.endsWith(".json"))
    .map((name) => basename(name, ".json"))
    .toSorted();
  const odd = scenarios.find((name) => !scenarioName.test(name));
  if (odd !== undefined)
    refuse(
      `The scenario file ${odd}.json in ${folder} has a name that cannot name a run folder. Rename it with letters, digits, dots, dashes and underscores, starting with a letter or digit.`,
    );
  const reserved = scenarios.find(
    (name) => name === "summary" || name === "summary.json",
  );
  if (reserved !== undefined)
    refuse(
      `The scenario file ${reserved}.json in ${folder} uses a reserved name. Rename it so it does not collide with summary.json.`,
    );
  return scenarios;
}

function settingsText(path: string): string {
  const file = readRegularFileNoFollow(path, settingsBytesLimit);
  if (file.kind === "read") return file.bytes.toString("utf8");
  if (file.kind === "missing") refuse(`The settings file ${path} is missing.`);
  refuse(`The settings file ${path} cannot be read: ${file.reason}`);
}

function matched(
  folder: string,
  entries: ReadonlyMap<string, Entry>,
): readonly ScenarioEntry[] {
  const names = scenarioNames(folder);
  const unsettled = names.filter((name) => !entries.has(name));
  if (unsettled.length > 0)
    refuse(
      `These scenarios have no settings: ${unsettled.join(", ")}. Add each to the settings' scenarios with its target.`,
    );
  const orphaned = [...entries.keys()].filter((name) => !names.includes(name));
  if (orphaned.length > 0)
    refuse(
      `The settings name scenarios with no file in ${folder}: ${orphaned.join(", ")}.`,
    );
  if (names.length === 0)
    refuse(`${folder} holds no scenario, so there is nothing to drive.`);
  return names.map((name) => {
    const entry = entries.get(name) ?? refuse(`No settings for ${name}.`);
    return { name, file: join(folder, `${name}.json`), ...entry };
  });
}

export function scenarioSettings(path: string, cwd: string): SettingsRead {
  const file = resolve(cwd, path);
  try {
    const text = settingsText(file);
    const value = parsedJson(text);
    if (value === undefined) refuse(`The settings file ${file} is not JSON.`);
    const entries = entriesOf(value);
    const scenarios = matched(join(dirname(file), "scenarios"), entries);
    return {
      kind: "read",
      scenarios: scenarios.map((entry) => ({
        ...entry,
        target: resolve(cwd, entry.target),
      })),
    };
  } catch (error) {
    if (error instanceof Refusal)
      return { kind: "refused", message: error.message };
    throw error;
  }
}
