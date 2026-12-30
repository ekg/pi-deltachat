/**
 * Shared normalized types for pi-deltachat.
 *
 * Only src/core/adapter.ts imports @deltachat/*. Only src/extension.ts imports
 * @earendil-works/pi-coding-agent at runtime. Everything else works on these
 * normalized records so the same policy runs for live events and recovery.
 */

export const PROFILE_NAME_RE = /^[a-z][a-z0-9_-]{0,47}$/;
export const ALIAS_RE = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;
export const REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export type ContactRole = "operator" | "peer";
export type ChatMode = "observe" | "addressed" | "participate";
export type ChatKind = "Single" | "Group" | "OutBroadcast" | "InBroadcast";

export interface ApprovedPolicyContact {
  ref: string;
  fingerprint: string;
  alias: string;
  role: ContactRole;
  coreContactId: number | null;
  address: string | null;
  displayName: string | null;
  authName: string | null;
  approvedAt: number;
  revokedAt: number | null;
}

export interface SenderBinding {
  /** Opaque profile-local reference derived from the key fingerprint. */
  ref: string | null;
  /** Structured OpenPGP v4 fingerprint (40 uppercase hex), when resolved. */
  fingerprint: string | null;
  alias: string | null;
  role: ContactRole | "self" | null;
  approved: boolean;
  isSelf: boolean;
  coreContactId: number | null;
  address: string | null;
  displayName: string | null;
  authName: string | null;
  /** Why a binding is missing/unresolved, when applicable. */
  unresolved?: string | null;
}

export interface AttachmentDescriptor {
  /** Opaque attachment ref scoped to the profile, derived from message ref. */
  ref: string;
  fileName: string | null;
  mime: string | null;
  bytes: number;
  downloadState: "Done" | "Available" | "Failure" | "Undecipherable" | "InProgress" | "Unknown";
  /** Present only when explicitly requested through dc_read. */
  localPath?: string;
}

export interface AuthenticationEvidence {
  /** Core is the transport authenticator; evidence records what we could bind. */
  source: "core-keyed-contact" | "core-unresolved" | "self" | "system";
  keyPresent: boolean;
  fingerprint: string | null;
  contactId: number | null;
  /** Set when this contact was matched against an approved policy key. */
  approvedRef: string | null;
  /** Set when a previously seen contact id now presents a different key. */
  identityChange?: {
    previousFingerprint: string;
    currentFingerprint: string | null;
  } | null;
}

export interface QuotedMessageSummary {
  ref: string | null;
  coreMessageId: number | null;
  senderRef: string | null;
  senderAlias: string | null;
  senderRole: ContactRole | "self" | null;
}

/**
 * Normalized inbound record (§9). `body` is external content and is never
 * persisted in the SQLite ledger; only a digest and processing facts are kept.
 */
export interface InboundRecord {
  sourceGeneration: string;
  coreMessageId: number;
  coreChatId: number;
  chatRef: string;
  chatKind: ChatKind;
  chatName: string;
  sender: SenderBinding;
  /** Normalized type: text/file/system/info/edit. */
  messageType: "text" | "file" | "mixed" | "info" | "unknown";
  timestampMs: number;
  receivedTimestampMs: number;
  observedAtMs: number;
  body: string;
  isEdited: boolean;
  isInfo: boolean;
  isForwarded: boolean;
  subject: string;
  parentRef: string | null;
  parentCoreMessageId: number | null;
  quoted: QuotedMessageSummary | null;
  attachment: AttachmentDescriptor | null;
  authEvidence: AuthenticationEvidence;
  /** Digest of body + file descriptor, for edit detection; not the body. */
  contentDigest: string;
}

export interface ChatEligibility {
  eligible: boolean;
  reason: string | null;
  memberRefs: string[];
  unknownMembers: Array<{ contactId: number; ref: string | null; name: string; address: string | null; reason: string }>;
  identityChanges: Array<{ contactId: number; ref: string; previous: string; current: string | null }>;
}

export interface ChatView {
  ref: string;
  coreChatId: number;
  kind: ChatKind;
  name: string;
  mode: ChatMode;
  eligible: boolean;
  eligibilityReason: string | null;
  participantRefs: string[];
  pendingCount: number;
  hold: ActiveHoldView | null;
  isMuted: boolean;
  archived: boolean;
  lastDispatchedAt: number | null;
}

export interface ActiveHoldView {
  holdId: string;
  scope: "profile" | "chat";
  chatRef: string | null;
  kind: "membership" | "loop" | "ledger" | "workspace" | "core" | "owner" | "baseline";
  reason: string;
  createdAt: number;
}

export type IncomingState =
  | "ignored"
  | "held"
  | "history_only"
  | "queued"
  | "dispatching"
  | "injected"
  | "uncertain"
  | "dismissed";

export type OutgoingState =
  | "intent"
  | "accepted"
  | "uncertain"
  | "failed"
  | "transport_delivered"
  | "dismissed";

export type RequestState = "open" | "answered" | "expired" | "dismissed";

export type BatchState =
  | "dispatching"
  | "injected"
  | "turn_complete"
  | "uncertain"
  | "dismissed";

export type OperatorCommand = "/dc pause" | "/dc resume" | "/dc status";

export interface BudgetConfig {
  windowMs: number;
  peerTurnsPerChat: number;
  peerTurnsProfile: number;
  outboundSends: number;
  consecutivePeerWakesPerChat: number;
  debounceMs: number;
  requestTtlMs: number;
  agedItemMs: number;
  batchMaxMessages: number;
  batchMaxBytes: number;
}

export const DEFAULT_BUDGET: BudgetConfig = {
  windowMs: 10 * 60 * 1000,
  peerTurnsPerChat: 6,
  peerTurnsProfile: 20,
  outboundSends: 30,
  consecutivePeerWakesPerChat: 8,
  debounceMs: 2000,
  requestTtlMs: 24 * 60 * 60 * 1000,
  agedItemMs: 24 * 60 * 60 * 1000,
  batchMaxMessages: 50,
  batchMaxBytes: 64 * 1024,
};

export const LIMITS = {
  defaultPage: 20,
  maxPage: 100,
  maxPageBytes: 16 * 1024,
  maxOutboundTextBytes: 8 * 1024,
  maxAttachmentBytes: 10 * 1024 * 1024,
  maxAliasLength: 48,
} as const;

export interface NormalizedInboundOptions {
  sourceGeneration: string;
  coreMessageId: number;
  coreChatId: number;
  chatRef: string;
  chatKind: ChatKind;
  chatName: string;
  sender: SenderBinding;
  messageType: InboundRecord["messageType"];
  timestampMs: number;
  receivedTimestampMs: number;
  observedAtMs: number;
  body: string;
  isEdited: boolean;
  isInfo: boolean;
  isForwarded: boolean;
  subject: string;
  parentRef: string | null;
  parentCoreMessageId: number | null;
  quoted: QuotedMessageSummary | null;
  attachment: AttachmentDescriptor | null;
  authEvidence: AuthenticationEvidence;
  contentDigest: string;
}

export interface IncomingRow {
  profileGeneration: string;
  coreMsgId: number;
  chatRef: string;
  coreChatId: number;
  senderRef: string | null;
  senderAlias: string | null;
  senderRole: string | null;
  observedAt: number;
  state: IncomingState;
  reason: string | null;
  batchId: string | null;
  piSessionRef: string | null;
  contentDigest: string | null;
  messageTs: number | null;
  receivedTs: number | null;
  parentRef: string | null;
  injectedAt: number | null;
  turnCompletedAt: number | null;
}

export interface OutgoingRow {
  opId: string;
  toolCallKey: string;
  requestKey: string | null;
  chatRef: string;
  coreChatId: number;
  inputDigest: string;
  requestId: string | null;
  replyParentRef: string | null;
  coreMsgId: number | null;
  coreMsgRef: string | null;
  state: OutgoingState;
  coreState: number | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  acceptedAt: number | null;
  deliveredAt: number | null;
  answeredAt: number | null;
  answerRef: string | null;
  retryAuthorized: boolean;
  batchId: string | null;
}
