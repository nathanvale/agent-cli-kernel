import type { SourceCode } from "eslint";

export function loadBiomeCategories(schemaPath?: string): ReadonlySet<string>;
export function loadFallowTargets(registryPath?: string): ReadonlySet<string>;
export function directiveBlockKind(
  block: readonly unknown[],
  source?: SourceCode,
  options?: { readonly allowBiomeLint?: boolean },
): "admitted" | "reason" | "text";
