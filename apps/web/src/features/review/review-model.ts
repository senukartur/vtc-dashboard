import { formatQuantity, type Locale, type QuantityUnit } from "../../shared/formatting.js";
import { type DTO, revisionFields, type TripSource, tripSources } from "../trips/transport.js";
import { formatRounded } from "../trips/trip-page-model.js";

/** Pure view model of the dispatch review queue and decision panel (VTC-059). */
export type QueueTab = "awaiting" | "decided";
export type QueueOrder = "asc" | "desc";
export type QueueGame = "ets2" | "ats";
export type QueueDecision = DTO["TripSummary"]["decision"];
export type QueueParams = {
  tab: QueueTab;
  game: QueueGame | undefined;
  /** Shared listTrips source filter (VTC-054) on both tabs. */
  source: TripSource | undefined;
  decision: QueueDecision | undefined;
  order: QueueOrder;
  trip: string | null;
};
export type QueueType = "late_telemetry" | "resubmission" | "manual" | "telemetry";
export type RuleFlag = "exceeded" | "check" | "none";
/** Return and reject share the reject decision; a return stores `returned_for_fixes` (VTC-169). */
export type Choice = "accept" | "return" | "reject";
export type ReviewTrip = Pick<
  DTO["TripPrivate"],
  | "summary"
  | "manualRevision"
  | "evidence"
  | "effectiveFacts"
  | "decisions"
  | "pendingProposalId"
  | "reviewReasonCodes"
  | "correction"
>;
export type ReviewData = Pick<
  DTO["Review"],
  | "acceptance"
  | "blockedReasonCodes"
  | "canDecide"
  | "factRevisionId"
  | "qualificationCheck"
  | "correctionReview"
> & { trip: ReviewTrip };
/** The pending proposal the decision form decides instead of the trip itself. */
export type ProposalMode = {
  proposal: DTO["TripProposal"];
  /** The driver's own correction (values by the trip owner): its decline can return or reject. */
  authored: boolean;
  /** A text-only request released before VTC-169: it can only be declined. */
  oldFormat: boolean;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const decisions: readonly QueueDecision[] = [
  "unassessed",
  "pending_review",
  "accepted",
  "rejected",
];
/** Qualification limits a reviewer may waive with explicit confirmation (policy, VTC-059A). */
/** The five level-limit failures; the older rule codes stay for decisions recorded before. */
export const overLimitCodes: ReadonlySet<string> = new Set([
  "qualification_cargo_mass",
  "qualification_cargo_damage",
  "qualification_distance",
  "qualification_trailer",
  "qualification_adr",
  "qualification_hard_mode",
  "rule_mass_exceeded",
  "rule_trailer_type_disallowed",
  "rule_adr_category_disallowed",
]);
export const lateTelemetryCode = "confirmed_facts_require_review";
export const selfReviewCode = "self_review_forbidden";
export const reasonLimit = 2048;
export const pageSize = 25;

/** Default order: Awaiting clears the oldest held report first, Decided shows the newest. */
export const defaultOrder = (tab: QueueTab): QueueOrder => (tab === "awaiting" ? "asc" : "desc");

/**
 * Validated queue state from the URL; unknown values fall back to the defaults. An unknown source
 * means any source and is never sent.
 */
export function queueParams(search: URLSearchParams): QueueParams {
  const view = search.get("tab"),
    tab: QueueTab = view === "decided" || view === "resolved" ? "decided" : "awaiting",
    game = search.get("game"),
    source = search.get("source"),
    decision = search.get("decision"),
    order = search.get("order"),
    trip = search.get("trip");
  return {
    tab,
    game: game === "ets2" || game === "ats" ? game : undefined,
    source: tripSources.find((value) => value === source),
    decision:
      tab === "decided" && decisions.includes(decision as QueueDecision)
        ? (decision as QueueDecision)
        : undefined,
    order: order === "asc" || order === "desc" ? order : defaultOrder(tab),
    trip: trip && UUID.test(trip) ? trip : null,
  };
}

/**
 * listTrips parameters for one queue page; the selection never reaches the API. Labels follow the
 * interface language rather than the saved account language.
 */
export function listQuery(params: QueueParams, cursor: string | null, locale?: "en" | "ru") {
  return {
    scope: "review",
    hold: params.tab === "awaiting" ? "true" : "false",
    game: params.game,
    source: params.source,
    decision: params.tab === "decided" ? params.decision : undefined,
    order: params.order,
    locale,
    limit: pageSize,
    cursor: cursor ?? undefined,
  };
}

export type QueueHeader =
  | { kind: "pending" }
  | { kind: "unavailable" }
  | { kind: "ready"; count: number; oldestAgeSeconds: number | null; ownExcluded: boolean };

/**
 * The queue header. Its count is the workspace summary's: trips the viewer can decide, without the
 * viewer's own. Own trips still listed on the page are marked and explained as not counted.
 */
export function queueHeaderState(
  summary: { count: number; oldestAgeSeconds: number | null } | undefined,
  pending: boolean,
  rows: readonly DTO["TripSummary"][] | undefined,
  memberId: string | undefined,
): QueueHeader {
  if (!summary) return { kind: pending ? "pending" : "unavailable" };
  return {
    kind: "ready",
    count: summary.count,
    oldestAgeSeconds: summary.oldestAgeSeconds,
    ownExcluded: !!rows?.some((row) => isOwn(row, memberId)),
  };
}

/** Search string of the validated queue filters (no selection, no cursor) for back links. */
export function queueSearch(search: URLSearchParams): string {
  const params = queueParams(search),
    next = new URLSearchParams();
  if (params.tab === "decided") next.set("tab", "decided");
  if (params.game) next.set("game", params.game);
  if (params.source) next.set("source", params.source);
  if (params.decision) next.set("decision", params.decision);
  if (params.order !== defaultOrder(params.tab)) next.set("order", params.order);
  const value = next.toString();
  return value ? `?${value}` : "";
}

/** Why the trip is in the queue, from the review block of a review-scope summary. */
export function queueType(summary: DTO["TripSummary"]): QueueType {
  const review = summary.review;
  if (!review) return summary.sourceKinds.includes("manual") ? "manual" : "telemetry";
  if (review.reasonCodes.includes(lateTelemetryCode)) return "late_telemetry";
  if (review.manualRevision && review.manualRevision.number > 1) return "resubmission";
  if (review.manualRevision) return "manual";
  return "telemetry";
}

/** The same queue type from the private trip of a review read (no review block there). */
export function reviewType(trip: ReviewTrip): QueueType {
  if (trip.reviewReasonCodes.includes(lateTelemetryCode)) return "late_telemetry";
  if (trip.manualRevision) return trip.manualRevision.number > 1 ? "resubmission" : "manual";
  return "telemetry";
}

/** Rule outcomes that record a pass; every other rule code needs an assessment. */
const passCodes = new Set(["rule_passed"]);
// Any qualification or rule code that is neither a pass nor an over-limit breach (a limit that
// could not be checked, no level, an unknown qualification instant) needs an assessment.
const checkCode = (code: string) =>
  ((code.startsWith("rule_") || code.startsWith("qualification_")) &&
    !passCodes.has(code) &&
    !overLimitCodes.has(code)) ||
  code === "unknown_rule_type";

/** Compact rules flag of a queue row from its stored review reasons. */
export function ruleFlag(reasonCodes: readonly string[]): RuleFlag {
  if (reasonCodes.some((code) => overLimitCodes.has(code))) return "exceeded";
  if (reasonCodes.some(checkCode)) return "check";
  return "none";
}

export const isOwn = (summary: DTO["TripSummary"], memberId: string | undefined) =>
  !!memberId && summary.owner.id === memberId;

/** Queue time: the current manual revision's submission, otherwise the queue entry time. */
export const submittedAt = (summary: DTO["TripSummary"]) =>
  summary.review?.manualRevision?.submittedAt ?? summary.review?.createdAt ?? null;

type Fields = DTO["ManualSubmissionFields"];
export type DiffField = keyof Fields;
export const diffFields: readonly DiffField[] = [
  "game",
  "origin",
  "destination",
  "cargo",
  "cargoMassKg",
  "trailerType",
  "actualDistanceM",
  "eventId",
  "comment",
  "evidenceIds",
];
export type DiffRow = {
  field: DiffField;
  current: Fields[DiffField] | null;
  changed: boolean;
  /** Present only when a previous revision of the same report is compared. */
  previous?: Fields[DiffField] | null;
};

/** The preceding revision of the same report, or null when lineage cannot be proven. */
export function previousRevision(
  current: DTO["ManualRevisionRead"],
  items: readonly DTO["ManualRevisionRead"][],
): DTO["ManualRevisionRead"] | null {
  if (!("reportId" in current)) return null;
  return (
    items.find(
      (item) =>
        "reportId" in item &&
        item.reportId === current.reportId &&
        item.number === current.number - 1,
    ) ?? null
  );
}

/** Field rows of the reviewed revision; with a predecessor every row also carries its value. */
export function diffRows(
  current: DTO["ManualRevisionRead"],
  previous: DTO["ManualRevisionRead"] | null,
): DiffRow[] {
  const now = revisionFields(current),
    before = previous ? revisionFields(previous) : null;
  return diffFields.map((field) => {
    const value = now[field] ?? null;
    if (!before) return { field, current: value, changed: false };
    const old = before[field] ?? null;
    return {
      field,
      current: value,
      previous: old,
      changed: JSON.stringify(value) !== JSON.stringify(old),
    };
  });
}

export type Blocker =
  | "self"
  | "blocked"
  | "choice"
  | "unavailable"
  | "return"
  | "reason"
  | "length"
  | "confirm"
  | "wait"
  | null;
export type DecisionState = {
  canSubmit: boolean;
  needsConfirmation: boolean;
  exceeded: DTO["QualificationRuleCheck"][];
  blockedCodes: string[];
  reasonLabel: "rejection" | "note";
  submitLabel: "reject" | "accept" | "record" | "return";
  blocker: Blocker;
  /** "Return for fixes" is offered: something is correctable (server `canReturn`). */
  canReturn: boolean;
};

/**
 * The choices the form offers. A return needs something correctable; an accepted trip's or another
 * proposal's decline only declines the proposal, so it offers no return.
 */
export function decisionChoices(review: ReviewData, proposal: ProposalMode | null = null) {
  const canReturn =
    !!review.correctionReview?.canReturn &&
    (!proposal || (proposal.authored && review.trip.summary.decision !== "accepted"));
  return {
    canReturn,
    choices: (canReturn ? ["accept", "return", "reject"] : ["accept", "reject"]) as Choice[],
  };
}

/** What the decision form allows right now. The server still enforces every rule. */
export function decisionState({
  review,
  choice,
  reason,
  confirmed,
  seconds,
  optionalAcceptReason = false,
  proposal = null,
}: {
  review: ReviewData;
  choice: Choice | null;
  reason: string;
  confirmed: boolean;
  seconds: number;
  optionalAcceptReason?: boolean;
  proposal?: ProposalMode | null;
}): DecisionState {
  // A proposal is accepted on its derived fact revision; an old-format request never.
  const acceptance = proposal
      ? proposal.oldFormat
        ? { mode: "unavailable" as const, blockedReasonCodes: [] }
        : (review.correctionReview?.proposalAcceptance ?? review.acceptance)
      : review.acceptance,
    mode = proposal && acceptance.mode === "over_limits" ? "ordinary" : acceptance.mode,
    { canReturn } = decisionChoices(review, proposal),
    trimmed = reason.trim(),
    self = review.blockedReasonCodes.includes(selfReviewCode),
    exceeded =
      mode === "over_limits"
        ? review.qualificationCheck.rules.filter((rule) => rule.result === "fail")
        : [],
    needsConfirmation = choice === "accept" && mode === "over_limits",
    // A proposal decision always needs a comment.
    optional = optionalAcceptReason && !proposal;
  const blocker: Blocker = self
    ? "self"
    : !review.canDecide
      ? "blocked"
      : !choice
        ? "choice"
        : choice === "accept" && mode === "unavailable"
          ? "unavailable"
          : choice === "return" && !canReturn
            ? "return"
            : !trimmed && !(optional && choice === "accept")
              ? "reason"
              : trimmed.length > reasonLimit
                ? "length"
                : needsConfirmation && !confirmed
                  ? "confirm"
                  : seconds > 0
                    ? "wait"
                    : null;
  return {
    canSubmit: blocker === null,
    needsConfirmation,
    exceeded,
    blockedCodes: mode === "unavailable" ? acceptance.blockedReasonCodes : [],
    reasonLabel: choice === "accept" || !choice ? "note" : "rejection",
    submitLabel: choice ?? "record",
    blocker,
    canReturn,
  };
}

/**
 * A distance or mass rounded for review display ("363 km", "16,8 т"); unknown stays unavailable
 * and never reads as zero. Exact values remain in the revision history.
 */
export function reviewQuantity(
  value: string | null | undefined,
  unit: QuantityUnit,
  locale: Locale,
) {
  return formatRounded(value ?? null, unit, locale) ?? formatQuantity(null, unit, locale);
}

/**
 * What a direct accept confirms on a telemetry trip the source did not fully verify (VTC-173):
 * shown as warnings with the distance to be credited. A proposal decision confirms nothing.
 */
export function acceptConfirmation(
  review: ReviewData,
  proposal: ProposalMode | null = null,
): DTO["ReviewAcceptanceConfirmation"] | null {
  return proposal ? null : (review.acceptance.confirmation ?? null);
}

/**
 * The credited-distance line of a direct accept confirmation: a firm promise when the trip can be
 * accepted, a conditional one while other blockers make acceptance unavailable.
 */
export function confirmationDistanceKey(review: ReviewData) {
  return review.acceptance.mode === "unavailable"
    ? ("confirmationDistanceBlocked" as const)
    : ("confirmationDistance" as const);
}

/** Exact DecisionInput; the over-limit flag is added only to a confirmed over-limit accept. */
export type DirectDecisionInput = DTO["DecisionInput"] & { proposalId: null };

export function decisionBody({
  review,
  choice,
  reason,
  confirmed,
}: {
  review: ReviewData;
  choice: Choice;
  reason: string;
  confirmed: boolean;
}): DirectDecisionInput {
  return {
    decision: choice === "accept" ? "accept" : "reject",
    reviewedRevisionId: review.trip.manualRevision?.id ?? review.factRevisionId,
    factRevisionId: review.factRevisionId,
    proposalId: null,
    reason: reason.trim(),
    ...(choice === "accept" && review.acceptance.mode === "over_limits" && confirmed
      ? { confirmOverLimits: true }
      : {}),
    ...(choice === "return" ? { returnForFixes: true } : {}),
  };
}

/**
 * Exact ProposalDecisionInput. Accepting approves the proposal; returning or rejecting the
 * driver's correction declines it and records the trip decision in the same command. Any other
 * decline only declines the proposal and keeps the effective result.
 */
export function proposalBody({
  review,
  proposal,
  choice,
  reason,
}: {
  review: ReviewData;
  proposal: ProposalMode;
  choice: Choice;
  reason: string;
}): DTO["ProposalDecisionInput"] {
  const base = { reviewedRevisionId: proposal.proposal.revisionId, reason: reason.trim() };
  if (choice === "accept") return { ...base, decision: "approve" };
  const decides = proposal.authored && review.trip.summary.decision !== "accepted";
  return {
    ...base,
    decision: "reject",
    ...(decides ? { tripDecision: choice === "return" ? "returned_for_fixes" : "rejected" } : {}),
  };
}

export type HistoryItem =
  | { kind: "revision"; id: string; number: number; at: string }
  | {
      kind: "decision";
      id: string;
      outcome: DTO["Decision"]["outcome"];
      reviewer: string | null;
      reason: string | null;
      overLimits: boolean;
      /** A reviewer's return for fixes rather than a final rejection. */
      returned: boolean;
      at: string;
    };

/** Submitted revisions and decisions, newest first; a decision precedes a same-time submission. */
export function historyItems(
  revisions: readonly DTO["ManualRevisionRead"][],
  decided: readonly DTO["Decision"][],
): HistoryItem[] {
  const items: HistoryItem[] = [
    ...revisions.map((revision) => ({
      kind: "revision" as const,
      id: revision.id,
      number: revision.number,
      at: revision.submittedAt,
    })),
    ...decided.map((decision) => ({
      kind: "decision" as const,
      id: decision.id,
      outcome: decision.outcome,
      reviewer: decision.reviewer?.nickname ?? null,
      reason: decision.reason,
      overLimits: decision.acceptedOverLimits,
      returned: decision.reasonCodes.includes("returned_for_fixes"),
      at: decision.decidedAt,
    })),
  ];
  return items.sort((a, b) =>
    a.at === b.at ? (a.kind === b.kind ? 0 : a.kind === "decision" ? -1 : 1) : a.at < b.at ? 1 : -1,
  );
}

/** Day, month and time for a constrained cell; the full value stays available as text. */
export function shortDate(value: string | null, locale: "ru" | "en", timeZone: string) {
  if (!value) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(locale === "ru" ? "ru-RU" : "en-GB", {
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      timeZone,
    }).format(date);
  } catch {
    return null;
  }
}
