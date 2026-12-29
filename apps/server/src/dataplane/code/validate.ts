/** The script validator lives in the compiler (overlay composites and `lib` are validated at compile time too). */
export { ALLOWED_BUILTINS, MAX_NESTING, MAX_SCRIPT_BYTES, MAX_SCRIPT_LINES, validateScript, type ScriptViolation, type ValidateOptions, type ValidationResult } from '@neurouter/compiler';
