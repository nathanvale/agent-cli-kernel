import { existsSync, realpathSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const localeNames = new Set(["localeCompare", "Collator"]);
const comparisons = new Set(["===", "!==", "==", "!="]);
const folding = new Set(["TemplateLiteral", "BinaryExpression"]);
const comma = { type: "Literal", value: "," };
const prototypeOwners = new Set([
  "Object",
  "Function",
  "CallableFunction",
  "NewableFunction",
]);
const ownerKeys = new WeakMap();

function constantText(context, node, depth = 0) {
  if (!node || depth > 8) return undefined;
  return folders[node.type]?.(context, node, depth + 1);
}

function foldAll(context, nodes, depth) {
  const parts = nodes.map((node) => constantText(context, node, depth));
  return parts.includes(undefined) ? undefined : parts;
}

function findVariable(scope, name) {
  for (let current = scope; current; current = current.upper) {
    const variable = current.set.get(name);
    if (variable) return variable;
  }
  return undefined;
}

const folders = {
  Literal: (context, node) =>
    typeof node.value === "string" ? node.value : undefined,
  TemplateLiteral(context, node, depth) {
    const parts = foldAll(context, node.expressions, depth);
    return parts
      ?.map((part, index) => node.quasis[index].value.cooked + part)
      .concat(node.quasis.at(-1).value.cooked)
      .join("");
  },
  BinaryExpression(context, node, depth) {
    if (node.operator !== "+") return undefined;
    return foldAll(context, [node.left, node.right], depth)?.join("");
  },
  CallExpression(context, { callee, arguments: args }, depth) {
    const list = callee.property?.name === "join" ? callee.object : undefined;
    if (list?.type !== "ArrayExpression") return undefined;
    const parts = foldAll(
      context,
      [...args, comma].concat(list.elements),
      depth,
    );
    return parts?.slice(args.length + 1).join(parts[0]);
  },
  Identifier(context, node, depth) {
    const definition = findVariable(
      context.sourceCode.getScope(node),
      node.name,
    )?.defs[0];
    const simple =
      definition?.parent?.kind === "const" &&
      definition.node.id === definition.name;
    return simple
      ? constantText(context, definition.node.init, depth)
      : undefined;
  },
};

function outermost(context, node) {
  return (
    !folding.has(node.parent?.type) ||
    constantText(context, node.parent) === undefined
  );
}

function typeServices(context) {
  const services = context.sourceCode.parserServices;
  return services?.program ? services : undefined;
}

function members(type) {
  return type.isUnion() ? type.types : [type];
}

function stable(node) {
  if (node.type === "Identifier" || node.type === "Literal") return true;
  return node.type === "TemplateLiteral" && node.expressions.length === 0;
}

function taken(scope) {
  const names = new Set();
  const below = (inner) => {
    for (const variable of inner.variables) names.add(variable.name);
    for (const reference of inner.references)
      names.add(reference.identifier.name);
    inner.childScopes.forEach(below);
  };
  below(scope);
  for (let upper = scope.upper; upper; upper = upper.upper)
    for (const variable of upper.variables) names.add(variable.name);
  return names;
}

function fresh(names, base) {
  let name = base;
  for (let count = 2; names.has(name); count += 1) name = `${base}${count}`;
  names.add(name);
  return name;
}

function closedStrings(type) {
  const parts = members(type);
  const absent = ts.TypeFlags.Undefined | ts.TypeFlags.Null;
  return (
    parts.some((part) => part.isStringLiteral()) &&
    parts.every((part) => part.isStringLiteral() || part.flags & absent)
  );
}

const kernelSource = fileURLToPath(new URL("../../src", import.meta.url));
const kernelEntry = fileURLToPath(
  new URL("../../src/kernel/index.ts", import.meta.url),
);
const kernelPackage = "agent-cli-kernel";
const ownerOptions = {
  noEmit: true,
  allowImportingTsExtensions: true,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  target: ts.ScriptTarget.ESNext,
  types: [],
  lib: ["lib.es5.d.ts"],
};

export function holdsKernelSource(folder) {
  return (
    existsSync(folder) && realpathSync(folder) === realpathSync(kernelSource)
  );
}

function exportedCauseKeys(entry) {
  const missing = (why) =>
    new Error(
      `repository/cause-literal-owner cannot learn the cause codes: ${why}. Repair: install ${kernelPackage} at its Pin again, so its entry exports commonCauses.`,
    );
  if (!existsSync(entry)) throw missing(`the kernel entry ${entry} is missing`);
  const program = ts.createProgram({
    rootNames: [entry],
    options: ownerOptions,
  });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(entry);
  const module = source && checker.getSymbolAtLocation(source);
  const exported = module
    ? checker
        .getExportsOfModule(module)
        .find(({ name }) => name === "commonCauses")
    : undefined;
  if (exported === undefined)
    throw missing(`${entry} does not export commonCauses`);
  const owner =
    exported.flags & ts.SymbolFlags.Alias
      ? checker.getAliasedSymbol(exported)
      : exported;
  const keys = checker
    .getTypeOfSymbol(owner)
    .getProperties()
    .map(({ name }) => name)
    .filter((name) => causeShape.test(name));
  if (keys.length === 0)
    throw missing(`commonCauses in ${entry} names no cause code`);
  return new Set(keys);
}

function commonCauseKeys(program) {
  if (!ownerKeys.has(program))
    ownerKeys.set(program, exportedCauseKeys(kernelEntry));
  return ownerKeys.get(program);
}

const partners = {
  BinaryExpression: (parent, node) =>
    comparisons.has(parent.operator)
      ? [parent.left, parent.right].find((side) => side !== node)
      : undefined,
  SwitchCase: (parent, node) =>
    parent.test === node ? parent.parent.discriminant : undefined,
};

function ownerImport(context, file, root, installed) {
  const imported = context.sourceCode.scopeManager.scopes.some(
    (scope) => scope.type === "module" && scope.set.has("commonCauses"),
  );
  if (imported) return "";
  const line = (from) =>
    ` Import the owner once: import type { commonCauses } from "${from}";`;
  if (installed) return line(kernelPackage);
  const owner = file.startsWith(`${root}/kernel/`) ? "causes.ts" : "index.ts";
  const from = posix.relative(posix.dirname(file), `${root}/kernel/${owner}`);
  return line(from.startsWith(".") ? from : `./${from}`);
}

const causeShape =
  /^(?:SUCCESS|USAGE|SCHEMA|DOMAIN|TRANSIENT|INTERNAL)_[A-Z0-9_]+$/;
const causeOwners = /\/kernel\/(?:causes|state-causes|stations)\.ts$/;
const programStartMessage =
  "Contract 3 source starts programs only through the programs add-on.";
const outputMessage =
  "Return domain data to the CLI output owner instead of accessing process streams.";
const stdinMessage =
  "Handlers must not read standard input; a held-open pipe hangs the command. Repair: take structured input through command options or arguments, or use the menu add-on for interactive input.";
const unlistedMemberMessage =
  "{{owner}}.{{member}} is not on the kernel's runtime allowlist. Repair: use a listed member, or propose adding a pure member to the allowlist in the kernel.";
const streams = new Set(["stdout", "stderr"]);
const stdinMembers = new Set(["stdin"]);
const dedicatedStreamMembers = new Set([...streams, ...stdinMembers]);
const streamOwners = new Set(["process", "Bun"]);
const runtimeMemberModules = new Set(["node:process", "process", "bun"]);
const runtimeGlobals = {
  Bun: "program",
  process: "output",
  console: "output",
  globalThis: "output",
  global: "output",
  self: "output",
  require: "program",
};
const globalHolders = new Set(["globalThis", "global", "self"]);
const bunStartMembers = new Set(["spawn", "spawnSync", "$"]);
const bunProgramStarts = new Set([
  ...bunStartMembers,
  "openInEditor",
  "WebView",
  "cron",
]);
const chainableProcess = new Set(
  "on once off addListener removeListener removeAllListeners prependListener prependOnceListener setMaxListeners".split(
    " ",
  ),
);
const allowedRuntimeMembers = {
  Bun: new Set(
    "version version_with_sha revision main env argv which file write sleep sleepSync nanoseconds hash sha SHA1 SHA224 SHA256 SHA384 SHA512 SHA512_256 MD4 MD5 CryptoHasher password deepEquals deepMatch inspect peek semver Glob Transpiler fileURLToPath pathToFileURL resolveSync stringWidth stripANSI sliceAnsi wrapAnsi escapeHTML indexOfLine concatArrayBuffers randomUUIDv5 randomUUIDv7 gzipSync gunzipSync deflateSync inflateSync zstdCompress zstdCompressSync zstdDecompress zstdDecompressSync readableStreamToArray readableStreamToBlob readableStreamToFormData readableStreamToText readableStreamToJSON readableStreamToBytes readableStreamToArrayBuffer ArrayBufferSink color Cookie CookieMap CSRF TOML YAML markdown JSON5 JSONC JSONL XML enableANSIColors isMainThread isStandaloneExecutable".split(
      " ",
    ),
  ),
  process: new Set(
    "env argv argv0 execArgv execPath exit exitCode pid ppid platform arch version versions release cwd uptime hrtime memoryUsage cpuUsage resourceUsage listeners listenerCount nextTick kill getuid geteuid getgid getegid getgroups umask title features isBun revision".split(
      " ",
    ),
  ),
  console: new Set(),
  child_process: new Set(),
  module: new Set(),
};
const runtimeModules = new Map(
  Object.keys(allowedRuntimeMembers).map((owner) => [
    owner.toLowerCase(),
    owner,
  ]),
);

function staticKey(node, computed = true) {
  if (!node) return undefined;
  if (!computed && node.type === "Identifier") return node.name;
  if (node.type === "Literal")
    return typeof node.value === "string" ? node.value : undefined;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0)
    return node.quasis[0].value.cooked;
  return undefined;
}

function specifierKey(specifier) {
  if (!["ImportSpecifier", "ExportSpecifier"].includes(specifier.type))
    return undefined;
  const name = specifier.imported ?? specifier.local;
  return name.name ?? name.value;
}

function isUnlistedRuntimeMember(owner, key) {
  if (!streamOwners.has(owner) || typeof key !== "string") return false;
  if (key === "default" || dedicatedStreamMembers.has(key)) return false;
  if (owner === "Bun" && bunProgramStarts.has(key)) return false;
  return !(owner === "process" && chainableProcess.has(key));
}

const bunSocketMembers = new Set(["listen", "connect"]);

function isAllowedBunSecrets(owner, key, allowBunSecrets) {
  return allowBunSecrets && owner === "Bun" && key === "secrets";
}

function isAllowedBunSockets(owner, key, allowBunSockets) {
  return allowBunSockets && owner === "Bun" && bunSocketMembers.has(key);
}

function isAllowedRuntimeMember(
  owner,
  key,
  route,
  allowBunSecrets = false,
  allowBunSockets = false,
) {
  if (allowedRuntimeMembers[owner].has(key)) return true;
  if (route === "export") return false;
  if (isAllowedBunSecrets(owner, key, allowBunSecrets)) return true;
  if (isAllowedBunSockets(owner, key, allowBunSockets)) return true;
  if (owner === "console") return route === "member";
  return (
    (streamOwners.has(owner) && dedicatedStreamMembers.has(key)) ||
    (route !== "import" && owner === "Bun" && bunStartMembers.has(key))
  );
}

function typeOnly(node) {
  return node.importKind === "type" || node.exportKind === "type";
}

function isAmbient(def) {
  if (def.type === "Type" || def.type === "TypeParameter") return true;
  for (let node = def.node; node; node = node.parent)
    if (node.declare || typeOnly(node)) return true;
  return false;
}

function isRuntimeDef(def) {
  return (
    isAmbient(def) ||
    (def.type === "ImportBinding" &&
      runtimeMemberModules.has(def.parent?.source?.value))
  );
}

function resolvedVariable(scope, identifier) {
  for (let current = scope; current; current = current.upper) {
    const reference = current.references.find(
      (ref) => ref.identifier === identifier,
    );
    if (reference) return reference.resolved;
  }
  return undefined;
}

function isRuntimeOwner(context, owner) {
  if (!streamOwners.has(owner?.name)) return false;
  const variable = resolvedVariable(context.sourceCode.getScope(owner), owner);
  return !variable || variable.defs.every(isRuntimeDef);
}

function runtimeMemberRule(members, messageId, message) {
  return {
    meta: {
      type: "problem",
      schema: [],
      messages: { [messageId]: message },
    },
    create(context) {
      const report = (node) => context.report({ node, messageId });
      const owned = (owner, key) =>
        isRuntimeOwner(context, owner) && members.has(key);
      return {
        ImportSpecifier(node) {
          if (node.importKind === "type" || node.parent.importKind === "type")
            return;
          const source = node.parent.source.value;
          if (
            runtimeMemberModules.has(source) &&
            members.has(node.imported.name ?? node.imported.value)
          )
            report(node);
        },
        MemberExpression(node) {
          if (owned(node.object, staticKey(node.property, node.computed)))
            report(node);
        },
        "ObjectPattern > Property"(node) {
          const { parent } = node.parent;
          if (
            owned(
              parent.init ?? parent.right,
              staticKey(node.key, node.computed),
            )
          )
            report(node);
        },
      };
    },
  };
}

export default {
  rules: {
    "no-locale-compare": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          locale:
            "localeCompare and Intl.Collator tie distinct keys and follow the runtime collation. Compare code units with < and >. Repair: (a, b) => (a < b ? -1 : a > b ? 1 : 0)",
        },
      },
      create(context) {
        const report = (node, name) => {
          if (localeNames.has(name))
            context.report({ node, messageId: "locale" });
        };
        const constant = (node) => {
          if (outermost(context, node))
            report(node, constantText(context, node));
        };
        return {
          "MemberExpression[computed=false]"(node) {
            report(node.property, node.property.name);
          },
          "ObjectPattern > Property[computed=false]"(node) {
            report(node.key, node.key.name);
          },
          Literal: constant,
          TemplateLiteral: constant,
          "BinaryExpression[operator='+']": constant,
          "CallExpression[callee.property.name='join']": constant,
        };
      },
    },
    "no-in-operator": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          in: "{{key}} is not declared on this type, and {{how}} also finds inherited members such as toString, so a payload passes a check for a key it never had; check own data and read it into a place typed unknown. Repair: (Object.hasOwn({{target}}, {{key}}) ? Reflect.get({{target}}, {{key}}) : undefined)",
          inBound:
            "{{key}} is not declared on this type, and {{how}} also finds inherited members such as toString; a second evaluation of {{target}} or {{key}} may yield another value, so bind both once, in the order {{how}} evaluates them, then read the own value into a place typed unknown. Repair: {{bindings}} const {{ownName}}: unknown = Object.hasOwn({{targetName}}, {{keyName}}) ? Reflect.get({{targetName}}, {{keyName}}) : undefined;",
          forIn:
            "for...in also walks inherited enumerable keys. Repair: for ({{binding}} of Object.keys({{target}}))",
        },
      },
      create(context) {
        const services = typeServices(context);
        if (!services) return {};
        const { program } = services;
        const checker = program.getTypeChecker();
        const text = (node) => context.sourceCode.getText(node);
        // Platform: Every object type resolves the Object.prototype members, and
        // every function type the Function.prototype ones, so a key found
        // only there is inherited, not declared.
        const inherited = (declaration) =>
          ts.isInterfaceDeclaration(declaration.parent) &&
          prototypeOwners.has(declaration.parent.name.text) &&
          program.isSourceFileDefaultLibrary(declaration.getSourceFile());
        const own = (symbol) =>
          symbol !== undefined &&
          !(
            symbol.declarations?.length && symbol.declarations.every(inherited)
          );
        const propertyOf = (type, key) => {
          if (key.isStringLiteral() || key.isNumberLiteral())
            return checker.getPropertyOfType(type, String(key.value));
          if (key.flags & ts.TypeFlags.UniqueESSymbol)
            return checker
              .getPropertiesOfType(type)
              .find((property) => property.escapedName === key.escapedName);
          return undefined;
        };
        const declared = (keyNode, targetNode) => {
          const keys = members(services.getTypeAtLocation(keyNode));
          const targets = members(
            services.getTypeAtLocation(targetNode),
          ).flatMap((type) => members(checker.getApparentType(type)));
          return keys.every((key) =>
            targets.some((type) => own(propertyOf(type, key))),
          );
        };
        const check = (node, keyNode, targetNode, how) => {
          if (declared(keyNode, targetNode)) return;
          const data = { key: text(keyNode), target: text(targetNode), how };
          if (stable(keyNode) && stable(targetNode)) {
            context.report({ node, messageId: "in", data });
            return;
          }
          const names = taken(context.sourceCode.getScope(node));
          const keyName = fresh(names, "key");
          const targetName = fresh(names, "target");
          const ownName = fresh(names, "own");
          const key = `const ${keyName} = ${data.key};`;
          const target = `const ${targetName} = ${data.target};`;
          const bindings =
            how === "Reflect.has" ? `${target} ${key}` : `${key} ${target}`;
          context.report({
            node,
            messageId: "inBound",
            data: { ...data, bindings, keyName, targetName, ownName },
          });
        };
        return {
          "BinaryExpression[operator='in']:not([left.type='PrivateIdentifier'])"(
            node,
          ) {
            check(node, node.left, node.right, "the in operator");
          },
          "CallExpression[callee.type='MemberExpression'][callee.object.name='Reflect'][arguments.length=2]"(
            node,
          ) {
            if (staticKey(node.callee.property, node.callee.computed) === "has")
              check(node, node.arguments[1], node.arguments[0], "Reflect.has");
          },
          ForInStatement(node) {
            context.report({
              node,
              messageId: "forIn",
              data: { binding: text(node.left), target: text(node.right) },
            });
          },
        };
      },
    },
    "cause-literal-owner": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          free: 'Cause code "{{code}}" is a free string here, so a renamed or removed code still compiles. Check it against the owner\'s keys where it stands.{{imports}} Repair: ("{{code}}" satisfies keyof typeof commonCauses)',
        },
      },
      create(context) {
        const file = context.filename.replaceAll("\\", "/");
        const srcDir = context.settings.kernel?.srcDir;
        if (typeof srcDir !== "string")
          throw new Error(
            "repository/cause-literal-owner needs settings.kernel.srcDir. Turn the rule on through kernelLint, which sets it.",
          );
        const root = posix.join(context.cwd.replaceAll("\\", "/"), srcDir);
        if (!file.startsWith(`${root}/`))
          throw new Error(
            `repository/cause-literal-owner lints ${file}, outside ${root}. Run ESLint from the folder that holds eslint.config.mjs.`,
          );
        const installed = !holdsKernelSource(root);
        const services = typeServices(context);
        if (!services || (!installed && causeOwners.test(file))) return {};
        const checker = services.program.getTypeChecker();
        const keys = commonCauseKeys(services.program);
        const ownerTyped = (type) =>
          type !== undefined &&
          closedStrings(type) &&
          [...keys].every((key) =>
            members(type).some(
              (part) => part.isStringLiteral() && part.value === key,
            ),
          );
        const tied = (node) => {
          const partner = partners[node.parent.type]?.(node.parent, node);
          return (
            ownerTyped(
              checker.getContextualType(
                services.esTreeNodeToTSNodeMap.get(node),
              ),
            ) ||
            (partner !== undefined &&
              ownerTyped(services.getTypeAtLocation(partner)))
          );
        };
        const judged = (node) =>
          node.parent?.type !== "TSLiteralType" && outermost(context, node);
        const causeAt = (node) => {
          const code = judged(node) ? constantText(context, node) : undefined;
          return keys.has(code) && causeShape.test(code) && !tied(node)
            ? code
            : undefined;
        };
        const imports = ownerImport(context, file, root, installed);
        const check = (node) => {
          const code = causeAt(node);
          if (code)
            context.report({
              node,
              messageId: "free",
              data: { code, imports },
            });
        };
        return {
          Literal: check,
          TemplateLiteral: check,
          "BinaryExpression[operator='+']": check,
          "CallExpression[callee.property.name='join']": check,
        };
      },
    },
    "no-domain-output": runtimeMemberRule(streams, "output", outputMessage),
    "no-stdin-read": runtimeMemberRule(stdinMembers, "stdin", stdinMessage),
    "no-process-reach": {
      meta: {
        type: "problem",
        schema: [
          {
            type: "object",
            properties: {
              allowBunSecrets: { type: "boolean" },
              allowBunSockets: { type: "boolean" },
            },
            additionalProperties: false,
          },
        ],
        messages: {
          program: programStartMessage,
          output: outputMessage,
          unlistedMember: unlistedMemberMessage,
        },
      },
      create(context) {
        const allowBunSecrets = context.options[0]?.allowBunSecrets === true;
        const allowBunSockets = context.options[0]?.allowBunSockets === true;
        const report = (node, owner, member) => {
          if (isUnlistedRuntimeMember(owner, member)) {
            context.report({
              node,
              messageId: "unlistedMember",
              data: { owner, member },
            });
            return;
          }
          context.report({
            node,
            messageId: (owner && runtimeGlobals[owner]) || "program",
          });
        };
        const reportTarget = (node, name, key) =>
          globalHolders.has(name)
            ? report(node, key || name)
            : report(node, name, key);
        const ownerOf = (source) => {
          const name = source && staticKey(source);
          return typeof name === "string"
            ? runtimeModules.get(name.replace(/^node:/, ""))
            : undefined;
        };
        const specifierAdmitted = (specifier, owner, route) => {
          const key = specifierKey(specifier);
          return (
            typeOnly(specifier) ||
            (key !== undefined &&
              isAllowedRuntimeMember(
                owner,
                key,
                route,
                allowBunSecrets,
                allowBunSockets,
              ))
          );
        };
        const specifiersUse = (node, route) => {
          const owner = ownerOf(node.source);
          if (!owner || owner === "child_process") return;
          if (typeOnly(node) && (owner !== "module" || route === "import"))
            return;
          if (
            (owner === "module" && route === "export") ||
            !node.specifiers?.length
          )
            return report(node, owner);
          for (const specifier of node.specifiers)
            if (!specifierAdmitted(specifier, owner, route))
              report(specifier, owner, specifierKey(specifier));
        };
        const load = (node, source) => {
          const owner = ownerOf(source);
          if (owner || !source || staticKey(source) === undefined)
            report(node, owner);
        };
        const pattern = (parent, identifier) =>
          parent?.type === "VariableDeclarator" &&
          parent.init === identifier &&
          parent.id.type === "ObjectPattern"
            ? parent.id
            : ["AssignmentExpression", "AssignmentPattern"].includes(
                  parent?.type,
                ) &&
                parent.right === identifier &&
                parent.left.type === "ObjectPattern"
              ? parent.left
              : undefined;
        const discardedCall = (member) => {
          const call = member.parent;
          const outer =
            call?.parent?.type === "ChainExpression" ? call.parent : call;
          return (
            call?.type === "CallExpression" &&
            call.callee === member &&
            (outer.parent?.type === "ExpressionStatement" ||
              outer.parent?.operator === "void")
          );
        };
        const refused = (name, key, route) =>
          globalHolders.has(name)
            ? Object.hasOwn(runtimeGlobals, key)
            : !isAllowedRuntimeMember(
                name,
                key,
                route,
                allowBunSecrets,
                allowBunSockets,
              );
        const memberUse = (member, name, ambient) => {
          const key = staticKey(member.property, member.computed);
          if (name === "process" && chainableProcess.has(key)) {
            if (!discardedCall(member)) report(member, name);
            return;
          }
          if (
            key === undefined ||
            (ambient && name === "console") ||
            refused(name, key, "member")
          )
            reportTarget(member, name, key);
        };
        const patternUse = (properties, name) => {
          for (const property of properties) {
            const key =
              property.key && staticKey(property.key, property.computed);
            if (
              property.type === "RestElement" ||
              key === undefined ||
              (name === "import.meta"
                ? property.computed || key === "require"
                : refused(name, key, "pattern"))
            )
              reportTarget(property, name, key);
          }
        };
        const typeUse = (parent) =>
          Boolean(parent) &&
          (["TSTypeQuery", "TSQualifiedName"].includes(parent.type) ||
            parent.operator === "typeof");
        const directLoad = (callee) => {
          const call = callee.parent;
          if (call?.type === "CallExpression" && call.callee === callee)
            load(call, call.arguments[0]);
          else if (!typeUse(call)) report(callee, "require");
        };
        const judge = (identifier, name, ambient) => {
          const { parent } = identifier;
          if (name === "require") return directLoad(identifier);
          const destructured = pattern(parent, identifier);
          if (
            parent?.type === "MemberExpression" &&
            parent.object === identifier
          )
            memberUse(parent, name, ambient);
          else if (destructured) patternUse(destructured.properties, name);
          else if (!typeUse(parent)) report(identifier, name);
        };
        return {
          ImportDeclaration: (node) => specifiersUse(node, "import"),
          ExportNamedDeclaration: (node) =>
            node.source && specifiersUse(node, "export"),
          ExportAllDeclaration: (node) => specifiersUse(node, "export"),
          ImportExpression: (node) => load(node, node.source),
          MetaProperty(node) {
            if (node.meta.name !== "import") return;
            const { parent } = node;
            const destructured = pattern(parent, node);
            if (parent?.type === "MemberExpression" && parent.object === node) {
              if (parent.computed) report(parent, "require");
              else if (parent.property.name === "require") directLoad(parent);
            } else if (destructured)
              patternUse(destructured.properties, "import.meta");
            else if (!typeUse(parent)) report(node, "require");
          },
          "Program:exit"(program) {
            const refs = context.sourceCode
              .getScope(program)
              .through.filter((ref) =>
                Object.hasOwn(runtimeGlobals, ref.identifier.name),
              );
            for (const scope of context.sourceCode.scopeManager.scopes)
              for (const name of Object.keys(runtimeGlobals)) {
                const variable = scope.set.get(name);
                if (variable?.defs.every(isAmbient))
                  refs.push(...variable.references);
              }
            for (const ref of new Set(refs))
              if (!ref.isTypeReference || ref.isValueReference)
                judge(
                  ref.identifier,
                  ref.identifier.name,
                  Boolean(ref.resolved?.defs.length),
                );
          },
        };
      },
    },
    "typescript-source": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          source:
            "Source is TypeScript (.ts, .mts or .cts). Repair: write this file as .ts, .mts or .cts.",
        },
      },
      create(context) {
        return {
          Program(node) {
            context.report({ node, messageId: "source" });
          },
        };
      },
    },
  },
};
