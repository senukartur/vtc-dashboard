import type { components } from "@vtc/contracts";
import type { ConfirmedEventContext } from "../events/contracts.js";
import {
  checkTrip,
  type CargoDamageAssessment,
  QUALIFICATION_REASONS,
  QUALIFICATION_UNKNOWN,
  type QualificationSnapshot,
  type TripCheck,
} from "../qualifications/check.js";
import type { Qualifications } from "../qualifications/service.js";
import { compareDecimal } from "../sources/contracts/decimal.js";
import type { NormalizedTripEvidence } from "../sources/contracts/evidence.js";

type S = components["schemas"];
export type Historical = Awaited<ReturnType<Qualifications["lookupInTransaction"]>>;
// Only level limits can be waived by an explicit staff override (policy 204).
export const OVER_LIMIT_CODES: ReadonlySet<string> = new Set(Object.values(QUALIFICATION_REASONS));
export const ACCEPTED_OVER_LIMITS = "accepted_over_limits";
const sorted = (values: readonly string[]) => [...new Set(values)].sort();
// A confirmed company event trip is credited without the level limits (VTC-157).
function check(
  e: NormalizedTripEvidence,
  history: Historical,
  event: ConfirmedEventContext | null,
  damage?: CargoDamageAssessment,
): TripCheck | null {
  const exempt = !!event && (event.attendanceStatus ?? "confirmed") === "confirmed";
  return history.status === "resolved" && !exempt
    ? checkTrip(history.limits, e, history.trailerGroups, damage)
    : null;
}
/** Facts a trip author can correct (VTC-169); every other fact is locked. */
export const CORRECTION_FIELDS = [
  "actualDistanceM",
  "actualStartAt",
  "actualCompletedAt",
  "originCityId",
  "destinationCityId",
  "cargoId",
  "cargoMassKg",
  "trailerTypeId",
] as const;
export type CorrectionField = (typeof CORRECTION_FIELDS)[number];
/**
 * Correctable facts of one fact revision, decided by fact state rather than reason codes. A manual
 * report can correct every reported fact except times (manual reports carry no trip date); a
 * telemetry fact only what the source left unconfirmed.
 */
export function editableFields(e: NormalizedTripEvidence): CorrectionField[] {
  if (e.provider === "manual")
    return CORRECTION_FIELDS.filter((f) => f !== "actualStartAt" && f !== "actualCompletedAt");
  const fields: CorrectionField[] = [];
  if (!e.wholeTripDistanceSupported) fields.push("actualDistanceM");
  if (!e.start.verifiedActual || !e.start.utc) fields.push("actualStartAt");
  if (!e.end.verifiedActual || !e.end.utc) fields.push("actualCompletedAt");
  if (e.origin.status !== "known") fields.push("originCityId");
  if (e.destination.status !== "known") fields.push("destinationCityId");
  if (e.cargo.status !== "known") fields.push("cargoId");
  if (e.cargoMassKg.status !== "known") fields.push("cargoMassKg");
  if (
    !e.trailers.complete ||
    !e.trailers.items.length ||
    e.trailers.items.some((t) => t.status !== "known")
  )
    fields.push("trailerTypeId");
  return fields;
}
/**
 * A partial recording no longer blocks acceptance once a reviewed author correction supplied the
 * whole-trip distance and both actual times are verified. Only derived facts carry resolution
 * provenance, and they become current only after a different reviewer approved them.
 */
function correctedRecording(e: NormalizedTripEvidence) {
  return (
    e.actualDistanceM.status === "known" &&
    e.actualDistanceM.sourceField.startsWith("resolution/") &&
    e.wholeTripDistanceSupported &&
    e.start.verifiedActual &&
    !!e.start.utc &&
    e.end.verifiedActual &&
    !!e.end.utc
  );
}
/** Decision reason code of an acceptance on the reviewer-confirmed measured distance (VTC-173). */
export const ACCEPTED_MEASURED_DISTANCE = "accepted_measured_distance";
// Times a reviewer may confirm. Receipt time never substitutes for a trip fact (telemetry v1).
const CONFIRMABLE_TIME_BASES: ReadonlySet<string> = new Set(["event", "checkpoint", "last-known"]);
export interface ReviewerConfirmation {
  /** Source-reported values the acceptance records as a reviewer confirmation. */
  changes: { actualDistanceM: string; actualStartAt?: string; actualCompletedAt?: string };
  /** Acceptance gaps the confirmation clears. */
  reasonCodes: string[];
}
/**
 * What a human reviewer's acceptance confirms on a delivered telemetry fact the source did not
 * fully verify (VTC-173): the measured distance becomes the trip distance, unverified recorded
 * times become confirmed. Null when nothing needs confirming or a required fact is missing
 * altogether: no positive measured distance, a missing, receipt-time or clock-anomalous time,
 * times out of order or in the future. An approved author distance correction always governs.
 */
export function reviewerConfirmation(
  e: NormalizedTripEvidence,
  now: string,
): ReviewerConfirmation | null {
  if (e.provider !== "ets2telemetry" || e.outcome !== "delivered") return null;
  const recording = e.recording !== "complete" && !correctedRecording(e),
    startOpen = !e.start.verifiedActual || !e.start.utc,
    endOpen = !e.end.verifiedActual || !e.end.utc,
    distanceOpen = e.actualDistanceM.status !== "known";
  const reasonCodes = [
    ...(recording ? ["recording_not_supported"] : []),
    ...(e.wholeTripDistanceSupported ? [] : ["whole_trip_distance_unknown"]),
    ...(distanceOpen ? ["actual_distance_unknown"] : []),
    ...(startOpen ? ["actual_start_unknown"] : []),
    ...(endOpen ? ["actual_completion_unknown"] : []),
  ];
  if (!reasonCodes.length) return null;
  if (
    e.actualDistanceM.status === "known" &&
    e.actualDistanceM.sourceField.startsWith("resolution/")
  )
    return null;
  const measured = e.measuredSegmentM;
  if (measured.status !== "known" || compareDecimal(measured.value, "0") <= 0) return null;
  const quality = (e.provenance as { quality?: { clockAnomaly?: unknown } } | null)?.quality;
  const anomaly = quality?.clockAnomaly === true || e.reasonCodes.includes("clock_anomaly");
  for (const [open, time] of [
    [startOpen, e.start],
    [endOpen, e.end],
  ] as const)
    if (open && (!time.utc || !CONFIRMABLE_TIME_BASES.has(time.basis) || anomaly)) return null;
  const start = e.start.utc as string,
    end = e.end.utc as string;
  if (start > end || start > now || end > now) return null;
  return {
    changes: {
      actualDistanceM: measured.value,
      ...(startOpen ? { actualStartAt: start } : {}),
      ...(endOpen ? { actualCompletedAt: end } : {}),
    },
    reasonCodes: reasonCodes.sort(),
  };
}
/**
 * The fact a reviewer confirmation derives, projected in memory for the review read; it matches
 * what Trips persist for the confirmation's resolution (the distance gets resolution provenance).
 */
export function confirmedEvidence(
  e: NormalizedTripEvidence,
  confirmation: ReviewerConfirmation,
): NormalizedTripEvidence {
  const projected = structuredClone(e);
  projected.actualDistanceM = {
    status: "known",
    value: confirmation.changes.actualDistanceM,
    sourceRecordId: e.sourceRecordId,
    sourceField: "resolution/preview/actualDistanceM",
  };
  projected.wholeTripDistanceSupported = true;
  for (const [field, key] of [
    ["start", "actualStartAt"],
    ["end", "actualCompletedAt"],
  ] as const) {
    const utc = confirmation.changes[key];
    if (utc) projected[field] = { utc, basis: "staff-resolution", verifiedActual: true };
  }
  return projected;
}
// Knowledge and qualification gates of a non-open trip; callers handle open trips first.
function examine(
  e: NormalizedTripEvidence,
  history: Historical,
  event: ConfirmedEventContext | null,
  human: boolean,
  damage?: CargoDamageAssessment,
) {
  const missing: string[] = [],
    violations: string[] = [];
  if (e.outcome === "cancelled") violations.push("terminal_outcome_not_delivered");
  if (e.outcome === "none") missing.push("terminal_outcome_unknown");
  if (e.provider === "ets2telemetry") {
    if (e.recording !== "complete" && !correctedRecording(e))
      missing.push("recording_not_supported");
    if (!e.wholeTripDistanceSupported) missing.push("whole_trip_distance_unknown");
    if (!e.start.verifiedActual || !e.start.utc) missing.push("actual_start_unknown");
    if (!e.end.verifiedActual || !e.end.utc) missing.push("actual_completion_unknown");
    if (
      e.start.verifiedActual &&
      e.end.verifiedActual &&
      e.start.utc &&
      e.end.utc &&
      e.start.utc > e.end.utc
    )
      violations.push("actual_time_order_invalid");
  } else {
    const provenance = e.provenance as { evidenceIds?: unknown[] };
    if (!provenance?.evidenceIds?.length) missing.push("manual_evidence_missing");
    if (!human) missing.push("manual_requires_other_reviewer");
  }
  if (e.actualDistanceM.status !== "known") missing.push("actual_distance_unknown");
  else if (compareDecimal(e.actualDistanceM.value, "0") <= 0)
    violations.push("actual_distance_not_positive");
  for (const field of ["origin", "destination", "cargo", "cargoMassKg"] as const)
    if (e[field].status !== "known") missing.push(`${field}_unknown`);
  if (
    !e.trailers.complete ||
    !e.trailers.items.length ||
    e.trailers.items.some((t) => t.status !== "known")
  )
    missing.push("trailer_context_unknown");
  const result = check(e, history, event, damage);
  const missingFinalDamage =
    e.outcome === "delivered" &&
    !!result &&
    (damage?.historyReasonCode !== undefined ||
      result.rules.some((rule) => rule.rule === "cargo_damage" && rule.result === "unknown"));
  if (history.status !== "resolved") missing.push(history.reasonCode);
  else if (result) {
    violations.push(
      ...result.rules.filter((r) => r.result === "fail").map((r) => QUALIFICATION_REASONS[r.rule]),
    );
    if (damage?.historyReasonCode) missing.push(damage.historyReasonCode);
    // Missing applicable final damage still requires review alongside a proven qualification failure.
    if (result.outcome === "unknown" || missingFinalDamage) missing.push(QUALIFICATION_UNKNOWN);
  }
  return { missing, violations, result, missingFinalDamage };
}
// Lifecycle and knowledge gates precede pure qualification checks. Missing evidence is never proof of violation.
export function classify(
  e: NormalizedTripEvidence,
  history: Historical,
  event: ConfirmedEventContext | null,
  workflow: readonly string[] = [],
  human = false,
  manualReviewRequired = false,
  damage?: CargoDamageAssessment,
) {
  if (e.outcome === "open")
    return {
      decision:
        human || e.provider === "manual" || manualReviewRequired || workflow.length
          ? ("pending_review" as const)
          : ("unassessed" as const),
      reasons: [
        ...new Set([
          "trip_open",
          ...workflow,
          ...(!human && (e.provider === "manual" || manualReviewRequired)
            ? ["manual_requires_other_reviewer"]
            : []),
        ]),
      ].sort(),
    };
  const { missing, violations, missingFinalDamage } = examine(e, history, event, human, damage);
  if (manualReviewRequired && !human) missing.push("manual_requires_other_reviewer");
  if (
    (missingFinalDamage && violations.every((code) => OVER_LIMIT_CODES.has(code))) ||
    ((e.provider === "manual" || manualReviewRequired) && !human)
  )
    return {
      decision: "pending_review" as const,
      reasons: [...new Set([...violations, ...missing, ...workflow])].sort(),
    };
  const reasons = [...new Set([...violations, ...missing, ...workflow])].sort();
  return {
    decision: violations.length
      ? ("rejected" as const)
      : missing.length || workflow.length
        ? ("pending_review" as const)
        : ("accepted" as const),
    reasons: reasons.length ? reasons : ["supported_rules_passed"],
  };
}
/** The check stored with a decision and shown for a pending trip. */
export function qualificationSnapshot(
  e: NormalizedTripEvidence,
  history: Historical,
  event: ConfirmedEventContext | null,
  damage?: CargoDamageAssessment,
): QualificationSnapshot {
  if (history.status !== "resolved")
    return {
      levelId: null,
      levelName: null,
      editVersion: null,
      limits: null,
      eventExempt: false,
      outcome: null,
      reasonCode: history.reasonCode,
      rules: [],
    };
  const result = check(e, history, event, damage);
  return {
    levelId: history.levelId,
    ...(history.trailerGroups ? { trailerGroups: history.trailerGroups } : {}),
    levelName: history.levelName,
    editVersion: history.editVersion,
    limits: history.limits,
    ...(damage ? { cargoDamageBasis: damage } : {}),
    eventExempt: result === null,
    ...(result === null
      ? {
          exemptionRules: checkTrip(history.limits, e, history.trailerGroups, damage).rules.map(
            (rule) => ({
              ...rule,
              result: "pass" as const,
            }),
          ),
        }
      : {}),
    outcome: result?.outcome ?? null,
    reasonCode: null,
    rules: result?.rules ?? [],
  };
}
export interface AcceptanceContext {
  hasTelemetrySource: boolean;
  eventInvalid: boolean;
  eventReviewRequired: boolean;
}
// How a different human reviewer may accept: ordinarily, only over qualification limits with
// explicit confirmation, or not at all. Over-limit acceptance requires a group without any
// telemetry source and with every other gate satisfied (policy 204).
export function acceptance(
  e: NormalizedTripEvidence,
  history: Historical,
  event: ConfirmedEventContext | null,
  context: AcceptanceContext,
  damage?: CargoDamageAssessment,
): { mode: S["ReviewAcceptance"]["mode"]; exceeded: string[]; blockedReasonCodes: string[] } {
  const eventCodes =
    context.eventInvalid || context.eventReviewRequired ? ["event_requires_review"] : [];
  if (e.outcome === "open")
    return {
      mode: "unavailable",
      exceeded: [],
      blockedReasonCodes: sorted(["trip_open", ...eventCodes]),
    };
  const { missing, violations, result } = examine(e, history, event, true, damage);
  // A proven failure hides unknown rules in classify(); every limit must still be known here.
  const gaps = [
      ...missing,
      ...(result?.rules.some((r) => r.result === "unknown") ? [QUALIFICATION_UNKNOWN] : []),
    ],
    exceeded = sorted(violations.filter((code) => OVER_LIMIT_CODES.has(code)));
  if (!violations.length && !gaps.length && !eventCodes.length)
    return { mode: "ordinary", exceeded: [], blockedReasonCodes: [] };
  const blockedReasonCodes = sorted([
    ...violations.filter((code) => !OVER_LIMIT_CODES.has(code)),
    ...gaps,
    ...eventCodes,
    ...(exceeded.length && context.hasTelemetrySource ? ["telemetry_source_present"] : []),
  ]);
  return {
    mode: exceeded.length && !blockedReasonCodes.length ? "over_limits" : "unavailable",
    exceeded,
    blockedReasonCodes,
  };
}
export function evaluationSnapshot(
  e: NormalizedTripEvidence,
  h: Historical,
  event: ConfirmedEventContext | null,
  confirmationAt: string,
): S["EvaluationSnapshot"] {
  return {
    factRevisionId: e.factRevisionId,
    qualificationAssignmentId: h.status === "resolved" ? h.assignmentId : null,
    levelId: h.status === "resolved" ? h.levelId : null,
    eventId: event?.eventId ?? null,
    attendanceRevisionId: event?.attendanceRevisionId ?? null,
    attributionAt: h.attributionAt,
    attributionBasis:
      h.attributionBasis === "unresolved"
        ? "unknown"
        : e.start.basis === "staff-resolution"
          ? "staff_resolution"
          : h.attributionBasis,
    reportingAt: e.provider === "manual" ? confirmationAt : e.end.verifiedActual ? e.end.utc : null,
  };
}
