import { relative } from 'node:path';
import ts from 'typescript';
import { createVitest, type ResolvedConfig } from 'vitest/node';

const tests = new Set(['it', 'test', 'describe']);
const hooks = new Set(['beforeAll', 'afterAll', 'beforeEach', 'afterEach']);
const modifiers = new Set(['skip', 'only', 'concurrent']);
const factories = new Set(['each', 'for', 'runIf', 'skipIf']);

async function collectTestFiles(root: string): Promise<Map<string, ResolvedConfig[]>> {
  delete process.env.SPLITBRIEF_COVERAGE_DIR;
  const files = new Map<string, ResolvedConfig[]>();
  for (const config of ['vitest.config.ts', 'testing/e2e/vitest.e2e.config.ts']) {
    const vitest = await createVitest(
      'test',
      { root, config, watch: false },
      { server: { middlewareMode: true, hmr: false, watch: null } },
    );
    try {
      for (const spec of await vitest.globTestSpecifications()) {
        const projects = files.get(spec.moduleId);
        if (projects) projects.push(spec.project.config);
        else files.set(spec.moduleId, [spec.project.config]);
      }
    } finally {
      await vitest.close();
    }
  }
  return files;
}

function unwrap(expression: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isSatisfiesExpression(expression)
  ) {
    expression = expression.expression;
  }
  return expression;
}

function vitestCall(
  expression: ts.Expression,
  checker: ts.TypeChecker,
  globals: boolean,
): string | undefined {
  const callee = unwrap(expression);
  if (ts.isCallExpression(callee) || ts.isTaggedTemplateExpression(callee)) {
    const factory = ts.isCallExpression(callee) ? callee.expression : callee.tag;
    if (ts.isPropertyAccessExpression(factory) && factories.has(factory.name.text)) {
      return vitestCall(factory.expression, checker, globals);
    }
    return undefined;
  }
  if (ts.isConditionalExpression(callee)) {
    const name = vitestCall(callee.whenTrue, checker, globals);
    return name === vitestCall(callee.whenFalse, checker, globals) ? name : undefined;
  }

  if (ts.isIdentifier(callee)) {
    const symbol = checker.getSymbolAtLocation(callee);
    const binding = symbol?.declarations?.[0];
    if (binding && ts.isImportSpecifier(binding)) {
      const { moduleSpecifier } = binding.parent.parent.parent;
      if (ts.isStringLiteral(moduleSpecifier) && moduleSpecifier.text === 'vitest') {
        return (binding.propertyName ?? binding.name).text;
      }
    }
    if (globals && !symbol) return callee.text;
    const value = constantValue(callee, checker);
    if (value !== callee) return vitestCall(value, checker, globals);
  }

  if (ts.isPropertyAccessExpression(callee)) {
    if (modifiers.has(callee.name.text)) return vitestCall(callee.expression, checker, globals);
    if (!tests.has(callee.name.text) && !hooks.has(callee.name.text)) return undefined;
    const binding = checker.getSymbolAtLocation(callee.expression)?.declarations?.[0];
    if (binding && ts.isNamespaceImport(binding)) {
      const { moduleSpecifier } = binding.parent.parent;
      if (ts.isStringLiteral(moduleSpecifier) && moduleSpecifier.text === 'vitest') {
        return callee.name.text;
      }
    }
  }
  return undefined;
}

function constantValue(expression: ts.Expression, checker: ts.TypeChecker): ts.Expression {
  const seen = new Set<ts.Symbol>();
  let value = unwrap(expression);
  while (ts.isIdentifier(value) || ts.isPropertyAccessExpression(value)) {
    let symbol = ts.isShorthandPropertyAssignment(value.parent)
      ? checker.getShorthandAssignmentValueSymbol(value.parent)
      : checker.getSymbolAtLocation(value);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    if (!symbol || seen.has(symbol)) break;
    const declaration = symbol.valueDeclaration;
    if (
      !declaration ||
      !ts.isVariableDeclaration(declaration) ||
      !(declaration.parent.flags & ts.NodeFlags.Const) ||
      !declaration.initializer
    ) {
      break;
    }
    seen.add(symbol);
    value = unwrap(declaration.initializer);
  }
  return value;
}

function findLimit(call: ts.CallExpression, hook: boolean, checker: ts.TypeChecker) {
  const options = call.arguments[1];
  if (options) {
    const object = constantValue(options, checker);
    if (ts.isObjectLiteralExpression(object)) {
      const property = object.properties.findLast(
        (entry): entry is ts.PropertyAssignment | ts.ShorthandPropertyAssignment =>
          (ts.isPropertyAssignment(entry) || ts.isShorthandPropertyAssignment(entry)) &&
          (ts.isIdentifier(entry.name) || ts.isStringLiteral(entry.name)) &&
          entry.name.text === 'timeout',
      );
      if (property) {
        const expression = ts.isPropertyAssignment(property) ? property.initializer : property.name;
        const value = constantValue(expression, checker);
        if (ts.isNumericLiteral(value)) {
          const site = object === unwrap(options) ? expression : options;
          return { site, limit: Number(value.text) };
        }
      }
    }
  }
  const argument = call.arguments[hook ? 1 : 2];
  if (argument) {
    const value = constantValue(argument, checker);
    if (ts.isNumericLiteral(value)) return { site: argument, limit: Number(value.text) };
  }
  return undefined;
}

const root = process.cwd();
const testFiles = await collectTestFiles(root);
const program = ts.createProgram([...testFiles.keys()], {
  module: ts.ModuleKind.NodeNext,
  noLib: true,
  types: [],
});
const checker = program.getTypeChecker();

for (const [path, projects] of [...testFiles].sort(([a], [b]) => a.localeCompare(b))) {
  const file = relative(root, path);
  const source = program.getSourceFile(path);
  if (!source) throw new Error(`Could not parse test file: ${file}`);

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      let violation:
        | { line: number; limit: number; defaultLimit: number; project: string }
        | undefined;
      for (const project of projects) {
        const name = vitestCall(node.expression, checker, project.globals);
        if (!name || (!hooks.has(name) && !tests.has(name))) continue;
        const hook = hooks.has(name);
        const defaultLimit = hook ? project.hookTimeout : project.testTimeout;
        const result = findLimit(node, hook, checker);
        if (
          result &&
          result.limit > defaultLimit &&
          (!violation || defaultLimit < violation.defaultLimit)
        ) {
          const { line } = node
            .getSourceFile()
            .getLineAndCharacterOfPosition(result.site.getStart());
          violation = { line: line + 1, limit: result.limit, defaultLimit, project: project.name };
        }
      }
      if (violation) {
        const { line, limit, defaultLimit, project } = violation;
        console.log(`${file}:${line} ${limit} > ${defaultLimit} (${project})`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}
