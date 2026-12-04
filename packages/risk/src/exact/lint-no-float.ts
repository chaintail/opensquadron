/** Development-only rule, exercised by node --test and runnable directly with Node 24. */
import * as ts from "typescript/unstable/ast";
import { API, TypeFlags } from "typescript/unstable/sync";
import type { Checker } from "typescript/unstable/sync";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const numericOperators = new Set([
  ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.AsteriskToken,
  ts.SyntaxKind.SlashToken, ts.SyntaxKind.PercentToken, ts.SyntaxKind.AsteriskAsteriskToken,
  ts.SyntaxKind.PlusEqualsToken, ts.SyntaxKind.MinusEqualsToken, ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken, ts.SyntaxKind.PercentEqualsToken, ts.SyntaxKind.AsteriskAsteriskEqualsToken,
  ts.SyntaxKind.LessThanLessThanToken, ts.SyntaxKind.GreaterThanGreaterThanToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken, ts.SyntaxKind.AmpersandToken,
  ts.SyntaxKind.BarToken, ts.SyntaxKind.CaretToken, ts.SyntaxKind.AmpersandEqualsToken,
  ts.SyntaxKind.BarEqualsToken, ts.SyntaxKind.CaretEqualsToken, ts.SyntaxKind.LessThanLessThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanEqualsToken, ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
]);

export function floatViolations(source: ts.SourceFile, checker: Checker): string[] {
  const errors: string[] = [];
  function report(node: ts.Node, reason: string) {
    const pos = source.getLineAndCharacterOfPosition(node.getStart());
    errors.push(`${source.fileName}:${pos.line + 1}:${pos.character + 1}: ${reason}`);
  }
  function numeric(node: ts.Node): boolean {
    const type = checker.getTypeAtLocation(node);
    if (!type) return true;
    return (type.flags & (TypeFlags.NumberLike | TypeFlags.Any | TypeFlags.Unknown)) !== 0
      || (type.isUnionType() && type.getTypes().some((part) => (part.flags & TypeFlags.NumberLike) !== 0));
  }
  function visit(node: ts.Node) {
    if (ts.isNumericLiteral(node) && !Number.isSafeInteger(Number(node.text))) report(node, "non-integer numeric literal");
    if (ts.isIdentifier(node) && ["Number", "parseFloat", "parseInt", "Math", "eval", "Function", "globalThis", "window", "self"].includes(node.text)) {
      const safeIntegerCheck = node.text === "Number" && ts.isPropertyAccessExpression(node.parent)
        && node.parent.expression === node && node.parent.name.text === "isSafeInteger";
      if (!safeIntegerCheck) report(node, "floating-point conversion or dynamic global access");
    }
    if (ts.isBinaryExpression(node) && numericOperators.has(node.operatorToken.kind)
      && (numeric(node) || numeric(node.left) || numeric(node.right))) report(node, "number arithmetic; use BigInt exact helpers");
    if (ts.isPrefixUnaryExpression(node) && numeric(node)) {
      const signedInteger = node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand)
        && Number.isSafeInteger(Number(node.operand.text));
      if (!signedInteger && node.operator !== ts.SyntaxKind.ExclamationToken) report(node, "numeric unary arithmetic");
    }
    if (ts.isPostfixUnaryExpression(node) && numeric(node)) report(node, "numeric increment or decrement");
    if (ts.isImportDeclaration(node) && node.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword) {
      if (!ts.isStringLiteral(node.moduleSpecifier) || !node.moduleSpecifier.text.startsWith(".")) {
        report(node, "runtime imports must stay within the exact risk package");
      }
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) report(node, "dynamic runtime import");
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier
      && (!ts.isStringLiteral(node.moduleSpecifier) || !node.moduleSpecifier.text.startsWith("."))) {
      report(node, "runtime re-exports must stay within the exact risk package");
    }
    if (ts.isIdentifier(node) && ["require", "NaN", "Infinity"].includes(node.text)) report(node, "non-exact runtime value");
    node.forEachChild(visit);
  }
  visit(source);
  return errors;
}

export function checkRiskPackage(): { files: string[]; errors: string[] } {
  const root = dirname(dirname(self));
  function filesAt(path: string): string[] {
    return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
      const pathName = join(path, entry.name);
      return entry.isDirectory() ? filesAt(pathName)
        : /\.[cm]?[jt]sx?$/.test(entry.name) && !entry.name.endsWith(".test.ts") && pathName !== self ? [pathName] : [];
    });
  }
  const files = filesAt(root);
  const api = new API();
  try {
    const config = join(root, "../tsconfig.json");
    const snapshot = api.updateSnapshot({ openProjects: [config] });
    const project = snapshot.getProject(config);
    if (!project) throw new Error("Risk type-checking project unavailable");
    const errors = files.flatMap((file) => {
      const source = project.program.getSourceFile(file);
      return source ? floatViolations(source, project.checker) : [`Missing source: ${file}`];
    });
    snapshot.dispose();
    return { files, errors };
  } finally {
    api.close();
  }
}

if (process.argv[1] === self) {
  const { files, errors } = checkRiskPackage();
  console.log(`${errors.length === 0 ? "PASS" : "FAIL"} no-float files=${files.length} violations=${errors.length}`);
  if (errors.length) { console.error(errors.join("\n")); process.exitCode = 1; }
}
