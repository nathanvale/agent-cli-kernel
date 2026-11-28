import type { Rule } from "eslint";

declare const kernelRepositoryRules: {
  readonly rules: Readonly<Record<string, Rule.RuleModule>>;
};

export default kernelRepositoryRules;
