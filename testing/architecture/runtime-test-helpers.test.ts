import { existsSync, readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const removedExports = [
  ['engine/calls/review-seat', 'isReviewSeatCall'],
  ['core/providers/catalog', 'KNOWN_PROVIDER_BASE_URLS'],
  ['core/providers/catalog', 'getProviderBaseURL'],
  ['core/discovery/model-catalog', 'areModelKeysEqual'],
  ['core/discovery/model-catalog', 'formatConservativeModelDisplay'],
  ['core/phases/labels', 'formatRoleLabel'],
  ['core/phases/rail', 'railStageRole'],
  ['features/workflow/display/build-progress/counts', 'passedCountSpans'],
  ['core/config/runtime/resolve', 'resolveEffortLevel'],
  ['cli/options/parsers', 'parseNumberOption'],
  ['engine/providers/models-dev/catalog', 'fetchModelsDevCatalog'],
  ['engine/detection/cache/store', 'loadRememberedCliRuntime'],
  ['engine/detection/service/results', 'resolveDetectionSourceContexts'],
  ['engine/implementers/isolation/breach', 'findIsolationBreach'],
  ['core/paths', 'CLARIFICATIONS_FILE'],
  ['core/paths', 'CONSTITUTION_CHECK_FILE'],
  ['core/paths', 'ANALYZE_FILE'],
] as const;

const movedFixtures = [
  ['saveState', 'core/state/persistence', 'state-ops'],
  ['writeConfig', 'core/config/load/io', 'config-io'],
  ['writeConfigDocument', 'core/config/load/io', 'config-io'],
  ['transactConfigDocumentForTest', 'core/config/load/io', 'config-io'],
  ['writeActive', 'core/sessions/active-pointer', 'active-pointer'],
  ['clearActive', 'core/sessions/active-pointer', 'active-pointer'],
  ['appendEngineEvent', 'core/sessions/log/writer', 'session-log'],
  ['withUpdatedTask', 'core/evidence/ledger-state', 'evidence-ledger'],
  ['rowText', 'features/workflow/conversation-rows/row-format/rows', 'event-rows'],
] as const;

function exportedNames(path: string): string[] {
  if (!existsSync(path)) return [];
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest);
  return source.statements.flatMap((statement) => {
    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause;
      return clause && ts.isNamedExports(clause)
        ? clause.elements.map(({ name }) => name.text)
        : [];
    }
    if (
      !ts.canHaveModifiers(statement) ||
      !ts.getModifiers(statement)?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)
    )
      return [];
    if (ts.isVariableStatement(statement)) {
      return statement.declarationList.declarations.flatMap(({ name }) =>
        ts.isIdentifier(name) ? [name.text] : [],
      );
    }
    if (ts.isFunctionDeclaration(statement) && statement.name) return [statement.name.text];
    return [];
  });
}

describe('runtime exports', () => {
  it.each(removedExports)('production module %s no longer exports %s', (owner, symbol) => {
    expect(exportedNames(`src/${owner}.ts`)).not.toContain(symbol);
  });

  it.each(movedFixtures)(
    'the fixture operation %s has its test-side owner',
    (symbol, oldOwner, owner) => {
      expect(exportedNames(`testing/helpers/${owner}.ts`)).toContain(symbol);
      expect(exportedNames(`src/${oldOwner}.ts`)).not.toContain(symbol);
    },
  );
});
