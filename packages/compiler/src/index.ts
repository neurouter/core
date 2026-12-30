export { COMPILER_VERSION } from './version.js';
export { compile, detectSpec, specFormatOf, buildHash, finalize, agentDefinition, withNamespace, toolInNamespace, stubsInNamespace, type CompileHooks, type CompileResult, type CompileStage, type DetectedSpec } from './compile.js';
export { compileOpenApi, cleanDescription, authHintOf, type AuthHint, type OpenApiCompileOutput } from './openapi/compile-openapi.js';
export { matchErrorBody, parseErrorWhen, parseBodyPath, statusOfErrorCode, errorRuleProblem, detectErrorBody, type BodyError, type ErrorWhen } from './error-body.js';
export { SchemaResolver, schemaDepth, countFields, defsOf, derefSchema, defRefName, withDefs, pruneDefs, INPUT_SCHEMA_LIMITS, OUTPUT_SCHEMA_LIMITS, OMITTED_KEY, type SchemaLimits, type ConvertResult } from './openapi/schema.js';
export { GRAPHQL_ACCEPT, GRAPHQL_INTROSPECTION_QUERY, readIntrospectionResponse, type IntrospectionOutcome } from './graphql/introspection.js';
export { compileGraphql, loadGraphqlSchema, selectionFor, buildDocument, documentWithSelection, documentForFields, pruneDocument, isListWrapper, connectionList, type GraphqlCompileOutput, type DocumentLimits } from './graphql/compile-graphql.js';
export { snakeCase, toToolName, nameFromMethodPath, uniquify, pyNamespace, pyIdent, isVerb, PY_KEYWORDS, destructiveVerb, DESTRUCTIVE_VERBS } from './naming.js';
export { parseOverlay, selectorLine, type ParsedOverlay } from './overlay/parse.js';
export { applyOverlay, matchesSelector, selectorClass, compositeTool, type ApplyResult } from './overlay/apply.js';
export { applyOverlayPatch, diffOverlays, OverlayPatchError, type PatchResult } from './overlay/patch.js';
export { overlaySelectors } from './overlay/selectors.js';
export { reservedToolName } from './overlay/apply.js';
export { parsePath, formatPath, getAll, deleteAt, replaceAt, includePaths, flattenAt, validatePaths, PathSyntaxError, type PathSeg } from './overlay/paths.js';
export { listSlot, schemaListKey, toolListKey, namesOneObject, PAGE_META_KEY, IDENTITY_KEY, RESULT_FACET_KEY, type ListSlot } from './list-shape.js';
export { shapeResponse, shapeOutputSchema, wrapStructured, clipToFit, fitJsonChars, cutJsonText, REDACTED_VALUE, type ShapeResult, type ShapeOptions, type TruncationInfo } from './shape.js';
export { generateStubs, generateOpsStub, SCRIPT_TIME_HELPERS, pySignatureFor, pyArgMap, pyNameMap, pascalCase, MAX_TYPED_DICTS, type StubOptions, type PyArgOptions } from './stubs.js';
export { scriptApi, scriptPrelude, scriptCommonTypeStubs, generateOpsStubV2, scriptErrorType, scriptErrorClass, pyCallText, pyValue, firstSentence, docstringV2, NR_HOST_STUBS, SCRIPT_ERROR_CLASSES, type ScriptApi, type ScriptApiOptions } from './script-api.js';
export { lint, LINT_WEIGHTS, type LintOptions } from './lint.js';
export { diffSpecs, type SpecChangeSummary, type OpRef } from './diff.js';
export { buildMockModel, objectProps, scalarTypeOf, type MockModel, type OpenApiMockModel, type GraphqlMockModel, type McpMockModel, type MockOperation, type MockResource, type MockOpKind } from './mock/model.js';
export {
  MockStore,
  MemoryMockStateStore,
  MockLimitError,
  sampleEntities,
  defaultScopeValue,
  newItem,
  seedItems,
  seedItemsFor,
  collectionSeed,
  scopeKeyOf,
  collectionKeyOf,
  mockShapeOf,
  collectionFull,
  itemJson,
  mockSeedKey,
  toMockNs,
  asStateStore,
  SEED_ITEMS,
  DEFAULT_SEED,
  MOCK_MAX_ITEMS,
  MOCK_MAX_ITEM_BYTES,
  type MockStoreOptions,
  type Collection,
  type MockNs,
  type MockScope,
  type MockStateStore,
} from './mock/store.js';
export { handleMockRequest, applyListQuery, MOCK_PAGING_HEADER, type MockRequest, type MockResponse } from './mock/handler.js';
export { MockFaults, capList, capGraphqlResult, capMcpValue, droppingStore, faultTargets, graphqlFaulted, isWriteMethod, mcpFaulted, type FaultPlan, type FaultState } from './mock/faults.js';
export { handleGraphqlMock, graphqlOperationType, graphqlSchemaOf, executableSchema, withoutIncremental } from './mock/graphql.js';
export { applySeedState, planSeedState, seedStateCollections, SeedStateError, SEED_STATE_SETTINGS, type SeedPlanEntry } from './mock/seed-state.js';
export { generateValue, seededFaker, hashSeed, stringFits, exampleFits, mockDataVersionOf, withMockDataVersion, MOCK_DATA_VERSION, mockScaleOf, withMockScale, mockScaleSegment, normalizeMockScale, scaledCount, MOCK_SCALE_MAX, MOCK_SCALE_PAGE_MAX, type MockDataVersion, type MockScale } from './mock/generate.js';
export { sha256Hex, jcsHash } from './util.js';
export { compileMcp, mcpToolName, checkSchemaBounds, MCP_SCHEMA_LIMITS, type McpCompileOutput, type McpCompileOptions } from './mcp/compile-mcp.js';
export { canonicalSnapshot, snapshotTool, isSnapshotDoc, readSnapshot, MCP_SNAPSHOT_FORMAT, type McpSnapshot, type McpSnapshotTool } from './mcp/snapshot.js';
export { scanHeaderParams, stripHeaderDecls, encodeHeaderValue, headerParamHeaders, type HeaderParam, type HeaderScan } from './mcp/x-mcp-header.js';
export { mcpRisk, writeVerbIn, firstSentenceOf, WRITE_VERBS, READ_VERBS, type AnnotationTrust, type McpRisk } from './mcp/risk.js';
export { sanitizeText, looksLikeInjection, suspiciousSentences, withoutSuspicious, sanitizeSchemaStrings, MCP_DESCRIPTION_MAX, MCP_PARAM_DESCRIPTION_MAX } from './mcp/sanitize.js';
export { classifyMcpChanges, autoAcceptable, mcpDrift, type McpToolChange, type McpChangeClass, type McpDrift } from './mcp/change-classify.js';
export { mcpMockCall, type McpMockResult } from './mcp/mock.js';

import type { MockStore } from './mock/store.js';
/** Reseeds a mock namespace (`environments.resetMock`). */
export function resetNamespace(store: MockStore, namespace: string, seed?: number): void {
  store.resetNamespace(namespace, seed);
}
export { checkExamples, describeTool, synthesizeExample, exampleProblems, leadSentences, relatedTools, hasMoreWithoutCursor, proseEnums, enumInProse, firstSentenceProblem, destructiveProblem, type CheckedExample, type DescribeOptions } from './describe.js';
export { LineIndex, tokenize, type Token, type TokenType, type TokenizeError, type TokenizeResult } from './script/tokenize.js';
export { ALLOWED_BUILTINS, MAX_NESTING, MAX_SCRIPT_BYTES, MAX_SCRIPT_LINES, validateScript, type ScriptViolation, type ValidateOptions, type ValidationResult } from './script/validate.js';
export { calledNames, libProblem, libToolRefs, reachableDefs, scriptToolRefs, type LibRefs } from './script/composite.js';
