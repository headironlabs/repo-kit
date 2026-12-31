import { isBuiltin } from "node:module";
import ts from "typescript";

export const UNSAFE_SPECIFIER_PATTERN = /[\x00-\x1f\x7f\\?#%]/;
const BARE_PACKAGE_PATTERN = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

export function extractBarePackageName(specifier: string): string | null {
  if (
    !specifier ||
    specifier.startsWith("/") ||
    specifier.includes(":") ||
    UNSAFE_SPECIFIER_PATTERN.test(specifier)
  ) {
    return null;
  }
  const parts = specifier.split("/");
  const prefixLength = specifier.startsWith("@") ? 2 : 1;
  if (parts.length < prefixLength) return null;
  const candidate = parts.slice(0, prefixLength).join("/");
  if (!BARE_PACKAGE_PATTERN.test(candidate)) return null;
  return parts
    .slice(prefixLength)
    .some((segment) => !segment || segment === "." || segment === "..")
    ? null
    : candidate;
}

export interface ExtractedModuleSpecifiers {
  readonly localSpecifiers: readonly string[];
  readonly bareSpecifiers: readonly string[];
  readonly invalidSpecifiers: readonly string[];
  readonly hasDynamicNonLiteralSpecifier: boolean;
  readonly hasUnsafeLoaderReference: boolean;
}

const SAFE_NODE_MODULE_EXPORTS = new Set([
  "SourceMap",
  "builtinModules",
  "constants",
  "findPackageJSON",
  "findSourceMap",
  "getCompileCacheDir",
  "getSourceMapsSupport",
  "isBuiltin",
  "stripTypeScriptTypes",
]);
const DANGEROUS_BUILTINS = new Set(["module", "node:module", "vm", "node:vm"]);
const LOADER_PROPERTIES = new Set([
  "createRequire",
  "dlopen",
  "registerHooks",
  "_load",
  "binding",
  "_linkedBinding",
  "mainModule",
  "eval",
  "Function",
]);
const UNSAFE_VALUE_IDENTIFIERS = new Set(["eval", "Function", "createRequire"]);

interface MemberInfo {
  readonly object: ts.Expression;
  readonly name: string | null;
  readonly isDynamic: boolean;
}

function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function readMember(node: ts.Expression): MemberInfo | null {
  if (ts.isPropertyAccessExpression(node)) {
    return { object: unwrap(node.expression), name: node.name.text, isDynamic: false };
  }
  if (!ts.isElementAccessExpression(node)) return null;
  const argument = unwrap(node.argumentExpression);
  return ts.isStringLiteralLike(argument)
    ? { object: unwrap(node.expression), name: argument.text, isDynamic: false }
    : { object: unwrap(node.expression), name: null, isDynamic: true };
}

function globalNameOf(node: ts.Expression): string | null {
  const unwrapped = unwrap(node);
  if (ts.isIdentifier(unwrapped)) return unwrapped.text;
  const member = readMember(unwrapped);
  if (!member || member.isDynamic || !ts.isIdentifier(member.object)) return null;
  return member.object.text === "globalThis" || member.object.text === "global"
    ? member.name
    : null;
}

function isImportMeta(node: ts.Expression): boolean {
  const unwrapped = unwrap(node);
  return (
    ts.isMetaProperty(unwrapped) &&
    unwrapped.keywordToken === ts.SyntaxKind.ImportKeyword &&
    unwrapped.name.text === "meta"
  );
}

function enclosingCalleeCall(node: ts.Node): ts.CallExpression | null {
  let current: ts.Node = node;
  while (current.parent && !ts.isCallExpression(current.parent)) {
    const parent = current.parent;
    if (
      ts.isParenthesizedExpression(parent) ||
      ts.isAsExpression(parent) ||
      ts.isTypeAssertionExpression(parent) ||
      ts.isNonNullExpression(parent) ||
      ts.isSatisfiesExpression(parent)
    ) {
      current = parent;
      continue;
    }
    return null;
  }
  return current.parent && current.parent.expression === current ? current.parent : null;
}

function isSafeGetBuiltinCall(node: ts.Node): boolean {
  const call = enclosingCalleeCall(node);
  if (!call || call.arguments.length !== 1 || !ts.isStringLiteralLike(call.arguments[0]!)) {
    return false;
  }
  const specifier = call.arguments[0]!.text;
  return isBuiltin(specifier) && !DANGEROUS_BUILTINS.has(specifier);
}

function isNonValueIdentifierPosition(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent) return true;
  return (
    ts.isTypeNode(parent) ||
    ts.isTypeReferenceNode(parent) ||
    ts.isTypeOfExpression(parent) ||
    ts.isInterfaceDeclaration(parent) ||
    ts.isTypeAliasDeclaration(parent) ||
    ts.isTypeParameterDeclaration(parent) ||
    ts.isClassDeclaration(parent) ||
    ts.isEnumDeclaration(parent) ||
    ((ts.isVariableDeclaration(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isBindingElement(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isImportEqualsDeclaration(parent) ||
      ts.isPropertyAccessExpression(parent)) &&
      parent.name === node) ||
    ((ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) &&
      (parent.name === node || parent.propertyName === node))
  );
}

function isUnsafeRequireIdentifier(node: ts.Identifier): boolean {
  if (!node.parent || isNonValueIdentifierPosition(node)) return false;
  if (UNSAFE_VALUE_IDENTIFIERS.has(node.text)) return true;
  if (node.text !== "require") return false;
  const member = readMember(node.parent as ts.Expression);
  if (member && member.object === node && !member.isDynamic) {
    return member.name !== "cache" && member.name !== "resolve";
  }
  return enclosingCalleeCall(node) === null;
}

function isUnsafeNodeModuleClause(node: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  if (ts.isImportDeclaration(node)) {
    if (node.importClause?.isTypeOnly) return false;
    if (!node.importClause || node.importClause.name) return true;
    const bindings = node.importClause.namedBindings;
    if (!bindings || ts.isNamespaceImport(bindings)) return true;
    return bindings.elements.some(
      (element) =>
        !element.isTypeOnly &&
        !SAFE_NODE_MODULE_EXPORTS.has(element.propertyName?.text ?? element.name.text),
    );
  }
  if (node.isTypeOnly) return false;
  if (!node.exportClause || ts.isNamespaceExport(node.exportClause)) return true;
  return node.exportClause.elements.some(
    (element) =>
      !element.isTypeOnly &&
      !SAFE_NODE_MODULE_EXPORTS.has(element.propertyName?.text ?? element.name.text),
  );
}

function isUnsafeMemberAccess(
  node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
): boolean {
  const member = readMember(node)!;
  const objectName = globalNameOf(member.object);
  if (
    member.isDynamic &&
    (objectName === "require" ||
      objectName === "module" ||
      objectName === "process" ||
      isImportMeta(member.object))
  ) {
    return true;
  }
  if (member.name && LOADER_PROPERTIES.has(member.name)) return true;
  if (member.name === "extensions" && objectName === "require") return true;
  if (member.name === "getBuiltinModule" && !isSafeGetBuiltinCall(node)) return true;
  if (
    (objectName === "globalThis" || objectName === "global") &&
    member.name === "require" &&
    !enclosingCalleeCall(node)
  ) {
    return true;
  }
  return (
    ((objectName === "require" && member.name === "resolve") ||
      (objectName === "module" && member.name === "require") ||
      (isImportMeta(member.object) && member.name === "resolve")) &&
    !enclosingCalleeCall(node)
  );
}

function bindingElementKey(node: ts.BindingElement): string | null {
  if (!node.propertyName) return ts.isIdentifier(node.name) ? node.name.text : null;
  return ts.isIdentifier(node.propertyName) || ts.isStringLiteralLike(node.propertyName)
    ? node.propertyName.text
    : null;
}

function scriptKindFor(filePath: string): ts.ScriptKind {
  if (/\.tsx$/i.test(filePath)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(filePath)) return ts.ScriptKind.JSX;
  return /\.(?:ts|mts|cts)$/i.test(filePath) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
}

export function extractModuleSpecifiers(
  filePath: string,
  sourceText: string,
): ExtractedModuleSpecifiers {
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(filePath),
  );
  const localSpecifiers: string[] = [];
  const bareSpecifiers: string[] = [];
  const invalidSpecifiers: string[] = [];
  let hasDynamicNonLiteralSpecifier = false;
  let hasUnsafeLoaderReference = false;
  const markUnsafeLoader = (): void => {
    hasDynamicNonLiteralSpecifier = true;
    hasUnsafeLoaderReference = true;
  };

  const classify = (specifier: string, allowDangerousBuiltin = false): void => {
    if (!specifier || UNSAFE_SPECIFIER_PATTERN.test(specifier)) invalidSpecifiers.push(specifier);
    else if (
      specifier === "." ||
      specifier === ".." ||
      specifier.startsWith("./") ||
      specifier.startsWith("../")
    ) {
      localSpecifiers.push(specifier);
    } else if (isBuiltin(specifier)) {
      if (!allowDangerousBuiltin && DANGEROUS_BUILTINS.has(specifier)) {
        markUnsafeLoader();
      }
    } else if (extractBarePackageName(specifier) === null) invalidSpecifiers.push(specifier);
    else bareSpecifiers.push(specifier);
  };

  for (const reference of sourceFile.referencedFiles) {
    const fileName = reference.fileName;
    const isAbsoluteOrScheme = fileName.startsWith("/") || fileName.includes(":");
    classify(
      fileName.startsWith("./") || fileName.startsWith("../") || isAbsoluteOrScheme
        ? fileName
        : `./${fileName}`,
    );
  }

  const handleCall = (node: ts.CallExpression): void => {
    const callee = unwrap(node.expression);
    if (callee.kind === ts.SyntaxKind.ImportKeyword) {
      const firstIsSpread = node.arguments.length >= 1 && ts.isSpreadElement(node.arguments[0]!);
      const secondIsSpread = node.arguments.length === 2 && ts.isSpreadElement(node.arguments[1]!);
      if (
        node.arguments.length < 1 ||
        node.arguments.length > 2 ||
        firstIsSpread ||
        secondIsSpread
      ) {
        markUnsafeLoader();
      } else if (ts.isStringLiteralLike(node.arguments[0]!)) {
        classify(node.arguments[0]!.text);
      } else {
        hasDynamicNonLiteralSpecifier = true;
      }
      return;
    }
    const name = globalNameOf(callee);
    if (name === "eval" || name === "Function" || name === "createRequire") {
      markUnsafeLoader();
      return;
    }
    if (name === "require") {
      if (node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0]!)) {
        classify(node.arguments[0]!.text);
      } else markUnsafeLoader();
      return;
    }
    const member = readMember(callee);
    if (!member) return;
    const objectName = globalNameOf(member.object);
    if (
      (objectName === "require" && member.name === "resolve") ||
      (objectName === "module" && member.name === "require") ||
      (isImportMeta(member.object) && member.name === "resolve")
    ) {
      if (node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0]!)) {
        classify(node.arguments[0]!.text);
      } else markUnsafeLoader();
    }
  };

  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      const specifier = node.moduleSpecifier.text;
      if (specifier === "module" || specifier === "node:module") {
        if (isUnsafeNodeModuleClause(node)) markUnsafeLoader();
        classify(specifier, true);
      } else {
        const isTypeOnly = ts.isImportDeclaration(node)
          ? Boolean(node.importClause?.isTypeOnly)
          : node.isTypeOnly;
        classify(specifier, isTypeOnly);
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      if (ts.isStringLiteralLike(node.moduleReference.expression)) {
        classify(node.moduleReference.expression.text);
      } else markUnsafeLoader();
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
        classify(node.argument.literal.text, true);
      } else markUnsafeLoader();
    } else if (ts.isNewExpression(node) && globalNameOf(node.expression) === "Function") {
      markUnsafeLoader();
    } else if (ts.isCallExpression(node)) handleCall(node);
    else if (ts.isBindingElement(node)) {
      const key = bindingElementKey(node);
      if (key && (LOADER_PROPERTIES.has(key) || key === "getBuiltinModule" || key === "require")) {
        markUnsafeLoader();
      }
    } else if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      isUnsafeMemberAccess(node)
    ) {
      markUnsafeLoader();
    } else if (ts.isIdentifier(node) && isUnsafeRequireIdentifier(node)) {
      markUnsafeLoader();
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return {
    localSpecifiers,
    bareSpecifiers,
    invalidSpecifiers,
    hasDynamicNonLiteralSpecifier,
    hasUnsafeLoaderReference,
  };
}
