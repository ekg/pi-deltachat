/**
 * Stable typed errors returned by the four model tools and local commands.
 */

export type DcErrorCode =
  | "not_initialized"
  | "invalid_profile"
  | "messaging_blocked"
  | "owner_conflict"
  | "ledger_error"
  | "core_unavailable"
  | "core_rejected"
  | "core_version_unsupported"
  | "invalid_input"
  | "invalid_ref"
  | "not_found"
  | "ambiguous_chat"
  | "chat_not_eligible"
  | "contact_not_approved"
  | "forbidden"
  | "operator_required"
  | "approval_required"
  | "conflict"
  | "size_limit"
  | "path_rejected"
  | "unsafe_file"
  | "attachment_not_ready"
  | "attachment_too_large"
  | "cross_chat_quote"
  | "budget_exceeded"
  | "request_expired"
  | "stale_control"
  | "uncertain_operation"
  | "duplicate_key"
  | "unsupported";

export class DcError extends Error {
  code: DcErrorCode;
  details: Record<string, unknown>;

  constructor(code: DcErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "DcError";
    this.code = code;
    this.details = details;
  }

  toJSON(): { error: { code: DcErrorCode; message: string; details?: Record<string, unknown> } } {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(Object.keys(this.details).length > 0 ? { details: this.details } : {}),
      },
    };
  }
}

export function toDcError(err: unknown): DcError {
  if (err instanceof DcError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new DcError("unsupported", message);
}

export function toolErrorResult(code: DcErrorCode, message: string, details: Record<string, unknown> = {}) {
  const payload = new DcError(code, message, details).toJSON();
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    details: payload,
    isError: true,
  };
}

export function toolOkResult(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    details: payload as Record<string, unknown>,
  };
}
