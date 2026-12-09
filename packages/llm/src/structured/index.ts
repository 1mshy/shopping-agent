// The structured-output ladder (S§5.7). It sits above the WireAdapter seam and names no provider.
export {
  type BatchAnswer,
  type BatchCheck,
  type BatchIssue,
  type BatchSpec,
  checkBatch,
  salvageArray,
} from './batch.ts';
export { EXTRACT_LIMITS, type Extracted, type ExtractFailure, extractJson } from './extract.ts';
export { chooseRung, type LadderRung } from './rung.ts';
export { exportSchema, type RelaxedKeyword, type SchemaExport, type SentSchema } from './schema.ts';
export {
  askStructured,
  askStructuredBatch,
  type InvalidProblem,
  type LadderTrace,
  type StructuredBatchRequest,
  type StructuredBatchResult,
  type StructuredCall,
  type StructuredCallRequest,
  type StructuredCallResult,
  type StructuredMiss,
  type StructuredRequest,
  type StructuredResult,
} from './structured.ts';
