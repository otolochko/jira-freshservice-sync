/**
 * Query parameters that sign or authorise one URL (a capability: whoever has the URL can read the file), so the same
 * file can be served under another value of them. Shared by inline media matching and debug trace redaction.
 */
export const SIGNATURE_PARAM = /^(?:token|jwt|signature|expires|policy|key-pair-id|x-amz-.+|x-goog-.+)$/i;
