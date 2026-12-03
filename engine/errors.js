// errors.js — EngineError and the error/warning code constants.
//
// Module-specific warning codes are listed in each module's file header; the
// ones every module may rely on are collected in WarningCode below.

export const ErrorCode = Object.freeze({
  NOT_A_TAR: 'NOT_A_TAR',
  TRUNCATED_TAR: 'TRUNCATED_TAR',
  NO_MANIFEST: 'NO_MANIFEST',
  MULTI_IMAGE_TAR: 'MULTI_IMAGE_TAR',
  UNSUPPORTED_LAYER_ENCODING: 'UNSUPPORTED_LAYER_ENCODING',
  UNSUPPORTED_LAYOUT: 'UNSUPPORTED_LAYOUT',
  HISTORY_JSON_INVALID: 'HISTORY_JSON_INVALID',
  BASE_INSPECT_INVALID: 'BASE_INSPECT_INVALID',
  NO_INPUT: 'NO_INPUT',
  IMAGE_TOO_LARGE: 'IMAGE_TOO_LARGE',
  INCONSISTENT_IMAGE: 'INCONSISTENT_IMAGE',
  WHITEOUT_NAME_INVALID: 'WHITEOUT_NAME_INVALID',
});

export const WarningCode = Object.freeze({
  HISTORY_UNRECONCILED: 'HISTORY_UNRECONCILED',
  LAYER_EXPECTATION_MISMATCH: 'LAYER_EXPECTATION_MISMATCH',
  BASE_BOUNDARY_UNKNOWN: 'BASE_BOUNDARY_UNKNOWN',
  BASE_IMAGE_NOT_PREFIX: 'BASE_IMAGE_NOT_PREFIX',
  BASE_PULL_REFUSED: 'BASE_PULL_REFUSED',
  BASE_PULL_FAILED: 'BASE_PULL_FAILED',
  BASE_INSPECT_TOO_LARGE: 'BASE_INSPECT_TOO_LARGE',
  CAPTURE_BUDGET_EXCEEDED: 'CAPTURE_BUDGET_EXCEEDED',
  SUBTLE_CRYPTO_UNAVAILABLE: 'SUBTLE_CRYPTO_UNAVAILABLE',
  HASH_FAILED: 'HASH_FAILED',
  SHELL_SPLIT_UNCERTAIN: 'SHELL_SPLIT_UNCERTAIN',
  AUFS_PLINK_IGNORED: 'AUFS_PLINK_IGNORED',
  WHITEOUT_INVALID: 'WHITEOUT_INVALID',
  SPARSE_ENTRY: 'SPARSE_ENTRY',
  LARGE_IMAGE: 'LARGE_IMAGE',
  APT_LOG_GZIP_FAILED: 'APT_LOG_GZIP_FAILED',
  APT_LOG_GZIP_TOO_LARGE: 'APT_LOG_GZIP_TOO_LARGE',
  APT_LOG_GZIP_BUDGET_EXCEEDED: 'APT_LOG_GZIP_BUDGET_EXCEEDED',
  FIX_REFUSED: 'FIX_REFUSED',
});

export class EngineError extends Error {
  /**
   * @param {string} code      one of ErrorCode
   * @param {string} message   human sentence
   * @param {Object} [details] JSON-safe
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
    this.details = details;
  }
}

/**
 * @param {string} module
 * @param {string} code
 * @param {'info'|'warn'|'error'} severity
 * @param {string} message
 * @param {Object} [details]
 * @returns {import('./types.js').Warning}
 */
export function makeWarning(module, code, severity, message, details) {
  const w = { code, severity, message, module };
  if (details !== undefined) w.details = details;
  return w;
}
