import { createHmac } from "node:crypto";
import type { components } from "@vtc/contracts";
import { applicationId, createAudit, newId, type TxContext, type UnitOfWork } from "@vtc/db";
import {
  and,
  desc,
  eq,
  inArray,
  lt,
  or,
  sql,
  tripDecisionCatchup,
  tripDecisionCommands,
  tripDecisions,
  tripEventAssociations,
  tripProposalReviews,
  tripProposals,
  tripReviewWork,
} from "@vtc/db/trip-decisions-schema";
import { createSchemaValidator } from "../../platform/http/schemas.js";
import {
  createQueue,
  type Handler,
  RetryableJobError,
  retryTransaction,
} from "../../platform/jobs/queue.js";
import { closed, createOutbox } from "../../platform/outbox/events.js";
import { tripDecisionCoordinator } from "../../use-cases/trip-decisions.js";
import type { Events } from "../events/service.js";
import { type Actor, type Identity, identityError } from "../identity/service.js";
import type { ManualReports } from "../manual-reports/service.js";
import {
  type CargoDamageAssessment,
  type QualificationSnapshot,
  telemetryDamage,
} from "../qualifications/check.js";
import type { Qualifications } from "../qualifications/service.js";
import { selectQuality } from "../reconciliation/quality.js";
import type { Reconciliation } from "../reconciliation/service.js";
import { canonicalJson, contentHash, numberDecimal } from "../sources/contracts/canonical.js";
import type { NormalizedTripEvidence } from "../sources/contracts/evidence.js";
import type { ResolutionValue } from "../trips/adjudication.js";
import { damageRevisionReasons } from "../trips/adjudication.js";
import type { TripState } from "../trips/groups.js";
import { ingestionConflictCodes, type Trips } from "../trips/service.js";
import {
  blockedOnlyByEditable,
  clientReasonCodes,
  correctionFacts,
  finalRejection,
  RETURNED_FOR_FIXES,
  returnedForFixes,
} from "./corrections.js";
import {
  ACCEPTED_MEASURED_DISTANCE,
  ACCEPTED_OVER_LIMITS,
  acceptance,
  classify,
  confirmedEvidence,
  editableFields,
  evaluationSnapshot,
  type Historical,
  qualificationSnapshot,
  reviewerConfirmation,
} from "./evaluation.js";
import { type Page, pagination } from "./pagination.js";
import { createReviewQueue } from "./review-queue.js";

type S = components["schemas"];
type Decision = typeof tripDecisions.$inferSelect;
type Proposal = typeof tripProposals.$inferSelect;
export interface TripDecisionsConfig {
  key: string;
  dispatchReviewStage3Enabled?: boolean;
}
export function validateTripDecisionsConfig(config: TripDecisionsConfig) {
  if (!/^[0-9a-f]{64}$/.test(config.key)) throw new Error("INVALID_TRIP_DECISIONS_CONFIG");
}
const validate = createSchemaValidator();
function input<T>(name: string, value: T): T {
  if (!validate.compile({ $ref: `urn:vtc:browser:v1#/$defs/${name}` })(value))
    throw identityError(422);
  return structuredClone(value);
}
function reason(value: string) {
  if (!value.trim() || value.length > 2048) throw identityError(422);
  return value.trim();
}
type Reviewers = Map<string, S["MemberSummary"]>;
function dto(row: Decision, e: NormalizedTripEvidence, reviewers: Reviewers): S["Decision"] {
  const reviewer = row.actorId ? reviewers.get(row.actorId) : null;
  if (reviewer === undefined) throw new Error("DECISION_REVIEWER_MISSING");
  return {
    id: row.id,
    outcome: row.outcome,
    reasonCodes: row.reasonCodes,
    reason: row.reason,
    decidedAt: row.decidedAt,
    reviewerId: row.actorId,
    reviewer,
    acceptedOverLimits:
      row.outcome === "accepted" &&
      row.actorId !== null &&
      row.reasonCodes.includes(ACCEPTED_OVER_LIMITS),
    reviewedRevisionId: row.reviewedRevisionId,
    basis: {
      factRevisionId: row.factId,
      qualificationAssignmentId: row.assignmentId,
      levelId: row.levelId,
      eventId: row.eventId,
      attendanceRevisionId: row.attendanceRevisionId,
      attributionAt: row.attributionAt,
      attributionBasis: row.attributionBasis,
      reportingAt: row.reportingAt,
    },
  };
}
function safeSourceFacts(e: NormalizedTripEvidence): S["SafeSourceFact"][] {
  return (
    [
      ["origin_city", e.origin],
      ["destination_city", e.destination],
      ["cargo", e.cargo],
      ["cargo_mass", e.cargoMassKg],
      ["actual_distance", e.actualDistanceM],
    ] as const
  ).map(([field, value]) => ({
    field,
    sourceValue:
      value.status === "known"
        ? typeof value.value === "string"
          ? value.value
          : value.value.entityId
        : null,
    sourceId: null,
    sourceLocale: null,
    mapNamespace: null,
    evidenceBasis: e.provider === "manual" ? "manual" : "event",
    evidenceRecordId: e.sourceRecordId,
    reasonCode: value.status === "unknown" ? value.reasonCode : null,
    candidateEntityIds: [],
  }));
}

function selectTelemetry(evidence: readonly NormalizedTripEvidence[], preferredId: string | null) {
  return selectQuality(
    evidence.filter((fact) => fact.provider === "ets2telemetry"),
    preferredId,
  ).selected;
}

export function createTripDecisions(
  unit: UnitOfWork,
  config: TripDecisionsConfig,
  ports: {
    identity: Identity;
    trips: Trips;
    qualifications: Qualifications;
    manual: ManualReports;
    events: Events;
    reconciliation?: Pick<Reconciliation, "stage3DuplicateCountInTransaction">;
    outbox?: Pick<ReturnType<typeof createOutbox>, "append">;
  },
  now = () => new Date(),
) {
  validateTripDecisionsConfig(config);
  const c = (tx: TxContext) => unit.client(tx),
    at = () => now().toISOString(),
    audit = createAudit(unit),
    outbox = ports.outbox ?? createOutbox(unit),
    page = pagination(config.key);
  const reviewQueue = createReviewQueue(unit, ports, page, now);
  const run = <T>(fn: (tx: TxContext) => Promise<T>) => retryTransaction(unit, fn);
  const prepare = tripDecisionCoordinator(ports).prepare;
  async function prepareReviewerCommand(tx: TxContext, id: string, actor: Actor) {
    if (config.dispatchReviewStage3Enabled)
      await ports.identity.authorizeInTransaction(tx, actor, "trips.review");
    const prepared = await prepare(tx, id, actor);
    if (config.dispatchReviewStage3Enabled && prepared.row.ownerId === actor.userId)
      throw identityError(403, "SELF_REVIEW_FORBIDDEN");
    return prepared;
  }
  async function assessDamage(
    tx: TxContext,
    e: NormalizedTripEvidence,
    h: Historical,
    evidence: readonly NormalizedTripEvidence[],
    preferredId: string | null,
  ): Promise<CargoDamageAssessment | undefined> {
    const fact = e.provider === "manual" ? (selectTelemetry(evidence, preferredId) ?? e) : e;
    const history = fact === e ? h : await ports.qualifications.lookupInTransaction(tx, fact);
    const maxPercent =
      history.status === "resolved" ? (history.limits.cargoDamageMaxPercent ?? null) : null;
    if (maxPercent === null && (h.status !== "resolved" || h.limits.cargoDamageMaxPercent == null))
      return;
    let observation = telemetryDamage(fact);
    if (fact.provider === "manual" && maxPercent !== null) {
      const provenance = fact.provenance as { reportId?: string; revisionId?: string } | null;
      const value =
        provenance?.reportId && provenance.revisionId
          ? await ports.manual.assessedDamageInTransaction(tx, {
              sourceRecordId: fact.sourceRecordId,
              reportId: provenance.reportId,
              revisionId: provenance.revisionId,
              ownerId: fact.ownerUserId,
            })
          : null;
      observation =
        value !== null && Number.isFinite(value) && value >= 0 && value <= 100
          ? {
              status: "known",
              sourceField: "manualRevision.cargoDamagePercent",
              sourceRecordId: fact.sourceRecordId,
              value: numberDecimal(value),
            }
          : {
              status: "unknown",
              sourceRecordId: fact.sourceRecordId,
              reasonCode: "manual_damage_unavailable",
            };
    }
    return {
      maxPercent,
      evidence: observation,
      factRevisionId: fact.factRevisionId,
      levelId: history.status === "resolved" ? history.levelId : null,
      ...(history.status === "resolved" ? { levelName: history.levelName } : {}),
      editVersion: history.status === "resolved" ? history.editVersion : null,
      ...(history.status === "unresolved" ? { historyReasonCode: history.reasonCode } : {}),
    };
  }
  async function confirmation(
    tx: TxContext,
    row: TripState,
    e: NormalizedTripEvidence,
    instant: string,
  ) {
    if (e.provider !== "manual") return instant;
    const [accepted] = await c(tx)
      .select({ attributionAt: tripDecisions.attributionAt })
      .from(tripDecisions)
      .where(
        and(
          eq(tripDecisions.tripId, row.id),
          eq(tripDecisions.outcome, "accepted"),
          eq(tripDecisions.attributionBasis, "manual_confirmation"),
        ),
      )
      .orderBy(desc(tripDecisions.sequence))
      .limit(1)
      .for("share");
    return accepted?.attributionAt ?? instant;
  }
  async function support(
    tx: TxContext,
    row: TripState,
    members: TripState[],
    eventOverride?: string,
  ) {
    const evidence = await ports.trips.reconciliation.evidence(
      tx,
      members.map((t) => t.id),
    );
    if (row.currentFactId && !evidence.some((e) => e.factRevisionId === row.currentFactId)) {
      const fact = (await ports.trips.adjudication.facts(tx, [row.currentFactId], true)).get(
        row.currentFactId,
      );
      if (!fact) throw new Error("TRIP_FACT_MISSING");
      evidence.push(fact.evidence);
    }
    const [association] = await c(tx)
      .select()
      .from(tripEventAssociations)
      .where(eq(tripEventAssociations.tripId, row.id))
      .for("share");
    const manualEvents = [
      ...new Set(
        evidence.flatMap((e) => {
          const p = e.provenance as { eventId?: string | null };
          return e.provider === "manual" && p?.eventId ? [p.eventId] : [];
        }),
      ),
    ];
    const selectedManualEvent = manualEvents.length === 1 ? manualEvents[0] : undefined;
    if (
      !association &&
      !eventOverride &&
      selectedManualEvent &&
      row.decision !== "accepted" &&
      row.decision !== "rejected"
    )
      await c(tx)
        .insert(tripEventAssociations)
        .values({ tripId: row.id, eventId: selectedManualEvent });
    const eventId = eventOverride ?? association?.eventId ?? selectedManualEvent;
    let event: Awaited<ReturnType<Events["currentAssociationInTransaction"]>> | null = null,
      eventInvalid = manualEvents.length > 1;
    if (eventId)
      try {
        event = await ports.events.currentAssociationInTransaction(tx, {
          eventId,
          memberId: row.ownerId,
          game: row.game,
        });
      } catch (error) {
        if ((error as { statusCode?: number }).statusCode === 409) eventInvalid = true;
        else throw error;
      }
    const histories = [];
    const history = async (e: NormalizedTripEvidence) => {
      const h = await ports.qualifications.lookupInTransaction(
        tx,
        e,
        await confirmation(tx, row, e, at()),
      );
      return [
        h.status,
        h.status === "resolved" ? h.assignmentId : h.reasonCode,
        h.status === "resolved" ? [h.levelId, h.editVersion] : null,
        ...(h.status === "resolved" && Object.keys(h.trailerGroups ?? {}).length
          ? [h.trailerGroups]
          : []),
      ];
    };
    for (const e of evidence) {
      const own = await history(e);
      // A direct accept checks the projected reviewer confirmation (VTC-173), whose confirmed start
      // can resolve a level the source fact cannot. Fence that history too, with the same pure
      // eligibility as `confirmable`; hashes of other facts stay unchanged.
      const confirmed =
        e.factRevisionId === row.currentFactId ? reviewerConfirmation(e, at()) : null;
      const projected = confirmed && (await history(confirmedEvidence(e, confirmed)));
      histories.push([
        e.factRevisionId,
        ...own,
        ...(projected && canonicalJson(projected) !== canonicalJson(own)
          ? [{ confirmed: projected }]
          : []),
      ]);
    }
    const trailerTypes = (await ports.trips.trailerTypesInTransaction?.(tx, evidence)) ?? {};
    const hash = contentHash(
      canonicalJson({
        ...(Object.keys(trailerTypes).length ? { trailerTypes } : {}),
        members: members.map((t) => [t.id, t.aliasOf, t.currentFactId]),
        facts: evidence.map((e) => e.factRevisionId).sort(),
        event,
        eventInvalid,
        histories,
        reconciliationPending: row.reviewReasons.includes("candidate_search_overflow"),
      }),
    );
    return {
      evidence,
      event,
      eventId: eventId ?? null,
      eventInvalid,
      eventOverridden:
        eventOverride !== undefined &&
        eventOverride !== (association?.eventId ?? selectedManualEvent),
      hash,
      trailerTypes,
    };
  }
  // A proposal can introduce a trailer absent from every original source fact.
  // Fence its grouping as well, without changing support hashes for ungrouped proposals.
  async function proposalSupportHash(
    tx: TxContext,
    row: TripState,
    hash: Buffer,
    derived?: NormalizedTripEvidence,
  ) {
    if (!derived) return hash;
    const h = await ports.qualifications.lookupInTransaction(
      tx,
      derived,
      await confirmation(tx, row, derived, at()),
    );
    if (h.status !== "resolved" || !Object.keys(h.trailerGroups ?? {}).length) return hash;
    return contentHash(
      canonicalJson({ support: hash.toString("hex"), trailerGroups: h.trailerGroups }),
    );
  }
  async function latest(tx: TxContext, id: string) {
    const [row] = await c(tx)
      .select()
      .from(tripDecisions)
      .where(eq(tripDecisions.tripId, id))
      .orderBy(desc(tripDecisions.sequence))
      .limit(1)
      .for("share");
    return row;
  }
  async function heldDamageCorrection(
    tx: TxContext,
    row: TripState,
    members: TripState[],
    s: Awaited<ReturnType<typeof support>>,
  ) {
    if (!row.reviewHold || !row.correctionPending || row.outcome !== "delivered") return null;
    const retained = s.evidence.find((fact) => fact.factRevisionId === row.currentFactId);
    if (retained?.provider !== "ets2telemetry") return null;
    const attendance = s.event?.confirmedEvent;
    if (
      !s.eventInvalid &&
      !s.event?.reviewRequired &&
      attendance &&
      (attendance.attendanceStatus ?? "confirmed") === "confirmed"
    )
      return null;

    const confirmed = await latest(tx, row.id);
    const reviewed = new Set(confirmed?.supportingFacts);
    if (confirmed) reviewed.add(confirmed.factId);
    const supported = new Set(s.evidence.map((fact) => fact.factRevisionId));
    const successor = await ports.trips.adjudication.telemetryDamageSuccessor(
      tx,
      row,
      members,
      retained,
      s.evidence,
      [...reviewed].filter((id) => !supported.has(id)),
    );
    if (!successor) return null;
    const before = telemetryDamage(retained);
    const after = telemetryDamage(successor.fact);
    if (
      before.status === "known"
        ? after.status === "known" && before.value === after.value
        : after.status === "unknown"
    )
      return null;
    const currentLevel = await ports.qualifications.lookupInTransaction(tx, retained);
    const nextLevel = successor.equivalentRaw
      ? currentLevel
      : await ports.qualifications.lookupInTransaction(tx, successor.fact);
    const capApplies = (history: Historical) =>
      history.status === "resolved" && history.limits.cargoDamageMaxPercent != null;
    if (!capApplies(currentLevel) && !capApplies(nextLevel)) return null;

    // The raw predecessor can drop out of live matching after staff derive a replacement from it.
    // Other absent support must be an earlier revision of this exact persisted telemetry source.
    const predecessorSupport = new Set([successor.predecessorId, ...successor.retiredSupport]);
    const onlyDamageHold = row.reviewReasons.every(
      (code) =>
        damageRevisionReasons.has(code) ||
        code === "confirmed_facts_require_review" ||
        code === "source_evidence_requires_review" ||
        (successor.requiresResolution &&
          ingestionConflictCodes.has(code) &&
          successor.fact.reasonCodes.includes(code)) ||
        (confirmed?.reasonCodes.includes(code) ?? false),
    );
    const selectable =
      successor.equivalentRaw &&
      capApplies(nextLevel) &&
      confirmed?.factId === retained.factRevisionId &&
      confirmed.outcome === row.decision &&
      !s.eventOverridden &&
      !s.eventInvalid &&
      !s.event?.reviewRequired &&
      confirmed.eventId === s.eventId &&
      confirmed.eventRevisionId === (s.event?.eventRevisionId ?? null) &&
      confirmed.attendanceRevisionId === (s.event?.attendanceRevisionId ?? null) &&
      onlyDamageHold &&
      [...reviewed].every((id) => supported.has(id) || predecessorSupport.has(id)) &&
      [...supported].every((id) => id === successor.fact.factRevisionId || reviewed.has(id));
    const mode = !selectable ? "blocked" : successor.requiresResolution ? "resolution" : "direct";
    return { fact: successor.fact, retained, mode } as const;
  }
  // A decided trip shows the check stored with its decision; a pending trip is checked live.
  async function qualificationView(
    tx: TxContext,
    actor: Actor,
    row: TripState,
    live: () => Promise<QualificationSnapshot | null>,
    retainDecided = true,
  ): Promise<S["QualificationCheck"] | null> {
    if (retainDecided && (row.decision === "accepted" || row.decision === "rejected")) {
      const stored = (await latest(tx, row.id))?.qualificationSnapshot;
      if (stored)
        return ports.qualifications.checkViewInTransaction(
          tx,
          actor,
          stored as unknown as QualificationSnapshot,
          "decision",
        );
    }
    const snapshot = await live();
    return snapshot
      ? ports.qualifications.checkViewInTransaction(tx, actor, snapshot, "current")
      : null;
  }
  // Every staff path first runs prepare() or authorizeInTransaction(), which take the company
  // row FOR UPDATE before anything else. Identity writers lock the company row first too, so
  // these identity FOR SHARE reads are serialized against them. System decisions need no lookup.
  async function reviewers(tx: TxContext, rows: readonly Decision[]): Promise<Reviewers> {
    const ids = [...new Set(rows.flatMap((row) => (row.actorId ? [row.actorId] : [])))];
    return ids.length ? ports.identity.memberSummariesInTransaction(tx, ids) : new Map();
  }
  async function decisionDto(tx: TxContext, row: Decision, people?: Reviewers) {
    const e = (await ports.trips.adjudication.facts(tx, [row.factId], true)).get(
      row.factId,
    )?.evidence;
    if (!e) throw new Error("DECISION_FACT_MISSING");
    return dto(row, e, people ?? (await reviewers(tx, [row])));
  }
  async function work(
    tx: TxContext,
    row: TripState,
    hash: Buffer,
    reasons: string[],
    pending: boolean,
  ) {
    await c(tx)
      .insert(tripReviewWork)
      .values({ tripId: row.id, supportHash: hash, reasons, pending, assessedAt: at() })
      .onDuplicateKeyUpdate({ set: { supportHash: hash, reasons, pending, assessedAt: at() } });
  }
  async function hasPendingProposal(
    tx: TxContext,
    members: TripState[],
    lock: true | "share" = true,
  ) {
    const [pending] = await c(tx)
      .select({ id: tripProposals.id })
      .from(tripProposals)
      .leftJoin(tripProposalReviews, eq(tripProposalReviews.proposalId, tripProposals.id))
      .where(
        and(
          inArray(
            tripProposals.tripId,
            members.map((t) => t.id),
          ),
          sql`${tripProposalReviews.proposalId} IS NULL`,
        ),
      )
      .limit(1)
      .for("share");
    return (
      !!pending ||
      (await ports.manual.hasPendingCorrectionsInTransaction(tx, members[0]?.id as string, lock))
    );
  }
  /**
   * The reviewer confirmation a direct acceptance of the current telemetry fact records (VTC-173).
   * Never for the trip owner, a group with a manual report, a held damage correction or while an
   * author correction waits for review: that correction is decided first and wins.
   */
  async function confirmable(
    tx: TxContext,
    prepared: Awaited<ReturnType<typeof prepare>>,
    actor: Actor,
    e: NormalizedTripEvidence,
    heldCorrection: unknown,
    instant: string,
    lock: true | "share",
  ) {
    const { row } = prepared;
    if (
      heldCorrection ||
      prepared.manual.reports.length ||
      row.ownerId === actor.userId ||
      e.factRevisionId !== row.currentFactId
    )
      return null;
    const confirmed = reviewerConfirmation(e, instant);
    if (!confirmed || (await hasPendingProposal(tx, prepared.members, lock))) return null;
    return confirmed;
  }
  async function commitDecision(
    tx: TxContext,
    prepared: Awaited<ReturnType<typeof prepare>>,
    s: Awaited<ReturnType<typeof support>> & { correctedTelemetry?: NormalizedTripEvidence },
    e: NormalizedTripEvidence,
    outcome: "accepted" | "rejected",
    explanation: string | null,
    actor: Actor | null,
    reviewedRevisionId: string | null,
    confirmOverLimits = false,
    proposalBaseFactId?: string,
    extraReasonCodes: readonly string[] = [],
  ) {
    const { row } = prepared,
      decidedAt = at(),
      previous = await latest(tx, row.id);
    const manualConfirmedAt = await confirmation(tx, row, e, decidedAt);
    const h = await ports.qualifications.lookupInTransaction(tx, e, manualConfirmedAt),
      damage = await assessDamage(tx, e, h, s.evidence, row.currentFactId),
      evaluation = classify(e, h, s.event?.confirmedEvent ?? null, [], true, false, damage),
      allowed =
        outcome === "accepted"
          ? acceptance(
              e,
              h,
              s.event?.confirmedEvent ?? null,
              {
                hasTelemetrySource: s.evidence.some((f) => f.provider === "ets2telemetry"),
                eventInvalid: s.eventInvalid,
                eventReviewRequired: !!s.event?.reviewRequired,
              },
              damage,
            )
          : null;
    // The flag must match the mode the reviewer saw: a missing or stale confirmation never
    // accepts, and nothing else can waive a gate.
    if (
      allowed &&
      (allowed.mode === "unavailable" ||
        (allowed.mode === "over_limits") !== (confirmOverLimits && actor !== null))
    )
      throw identityError(409, "RESOLUTION_REQUIRED");
    if (allowed && actor && config.dispatchReviewStage3Enabled) {
      const telemetry = s.correctedTelemetry ?? selectTelemetry(s.evidence, row.currentFactId);
      // A reviewed resolution may repair the governing telemetry fact itself.
      // Other proposals must also pass the untouched governing telemetry basis.
      const governingFactId = telemetry?.factRevisionId;
      const resolvesTelemetry =
        e.provider === "ets2telemetry" && proposalBaseFactId === governingFactId;
      if (telemetry && governingFactId !== e.factRevisionId && !resolvesTelemetry) {
        const historical = await ports.qualifications.lookupInTransaction(tx, telemetry);
        const telemetryAcceptance = acceptance(
          telemetry,
          historical,
          s.event?.confirmedEvent ?? null,
          {
            hasTelemetrySource: true,
            eventInvalid: s.eventInvalid,
            eventReviewRequired: !!s.event?.reviewRequired,
          },
          await assessDamage(tx, telemetry, historical, s.evidence, row.currentFactId),
        );
        if (telemetryAcceptance.mode !== "ordinary")
          throw identityError(409, "RESOLUTION_REQUIRED");
      }
    }
    const overLimits = allowed?.mode === "over_limits";
    const basis = evaluationSnapshot(e, h, s.event?.confirmedEvent ?? null, manualConfirmedAt),
      pending = await hasPendingProposal(tx, prepared.members);
    const changed = await ports.trips.adjudication.write(
      tx,
      row,
      {
        decision: outcome,
        reviewHold: pending,
        correctionPending: pending,
        reviewReasons: pending
          ? ["proposal_pending"]
          : outcome === "rejected"
            ? evaluation.reasons
            : [],
        reportingAt: basis.reportingAt,
      },
      e,
      actor !== null,
    );
    const credits = await ports.trips.reconciliation.credits(tx, [row.id]),
      contributionVersion = (credits[0]?.version ?? 0) + 1;
    await ports.qualifications.replaceContributionsInTransaction(tx, [
      {
        tripId: row.id,
        expectedTripVersion: changed.version,
        version: contributionVersion,
        factId: e.factRevisionId,
        ...(e.provider === "manual" ? { manualConfirmedAt } : {}),
      },
    ]);
    const id = newId(),
      saved: Decision = {
        id,
        tripId: row.id,
        sequence: (previous?.sequence ?? 0) + 1,
        factId: e.factRevisionId,
        outcome,
        actorId: actor?.userId ?? null,
        reviewedRevisionId,
        reason: explanation,
        reasonCodes:
          allowed?.mode === "over_limits"
            ? [...allowed.exceeded, ACCEPTED_OVER_LIMITS]
            : extraReasonCodes.length
              ? [...new Set([...evaluation.reasons, ...extraReasonCodes])].sort()
              : evaluation.reasons,
        assignmentId: basis.qualificationAssignmentId,
        levelId: basis.levelId,
        // Later ladder edits never rewrite the check this decision was made on.
        qualificationSnapshot: qualificationSnapshot(
          e,
          h,
          s.event?.confirmedEvent ?? null,
          damage,
        ) as unknown as Record<string, unknown>,
        eventId: basis.eventId,
        eventRevisionId: s.event?.eventRevisionId ?? null,
        attendanceRevisionId: basis.attendanceRevisionId,
        attributionAt: basis.attributionAt,
        attributionBasis: basis.attributionBasis,
        reportingAt: basis.reportingAt,
        supportingFacts: s.evidence.map((f) => f.factRevisionId).sort(),
        decidedAt,
      };
    await c(tx).insert(tripDecisions).values(saved);
    await ports.manual.groupDecisionInTransaction(tx, row.id, decidedAt);
    if (pending) await ports.manual.groupDecisionInTransaction(tx, row.id, null);
    await audit.append(tx, {
      actorKind: actor ? "user" : "system",
      actorId: actor?.userId ?? null,
      operation: "report.reviewed",
      subjectKind: "trip",
      subjectId: row.id,
      occurredAt: decidedAt,
      reason: actor ? "staff_review" : "operator_request",
    });
    if (overLimits && actor)
      await audit.append(tx, {
        actorKind: "user",
        actorId: actor.userId,
        operation: "report.accepted_over_limits",
        subjectKind: "trip",
        subjectId: row.id,
        occurredAt: decidedAt,
        reason: "staff_review",
      });
    const eventId = newId();
    await outbox.append(tx, {
      eventId,
      type: "trip.decision_changed",
      schemaVersion: 1,
      aggregate: { kind: "trip", id: row.id, version: changed.version },
      occurredAt: decidedAt,
      correlationId: eventId,
      causationId: null,
      data: { decisionId: id, contributionVersion },
    });
    const committedSupport = await support(
      tx,
      changed,
      await ports.trips.groups.members(tx, [changed.id], true),
    );
    await work(tx, changed, committedSupport.hash, pending ? ["proposal_pending"] : [], pending);
    return { data: dto(saved, e, await reviewers(tx, [saved])), version: changed.version };
  }
  async function assess(tx: TxContext, id: string) {
    await evaluateInTransaction(tx, id);
    const root = await ports.trips.groups.resolve(tx, id, true);
    await ports.trips.adjudication.assessmentComplete(tx, root.id);
  }
  async function evaluateInTransaction(tx: TxContext, id: string) {
    const prepared = await prepare(tx, id),
      { row, members } = prepared,
      s = await support(tx, row, members);
    if (!row.currentFactId) return;
    const [old] = await c(tx)
      .select()
      .from(tripReviewWork)
      .where(eq(tripReviewWork.tripId, row.id))
      .for("update");
    if (old?.supportHash.equals(s.hash)) return;
    const current = s.evidence.find((e) => e.factRevisionId === row.currentFactId);
    if (!current) throw new Error("TRIP_FACT_MISSING");
    // A source revision that ingestion held (not current, carrying its conflict codes) is never
    // the worker's basis; its codes keep the trip in review until staff decide.
    const holds = (f: NormalizedTripEvidence) =>
      f.factRevisionId === row.currentFactId
        ? []
        : f.reasonCodes.filter((code) => ingestionConflictCodes.has(code));
    const held = new Set(s.evidence.flatMap(holds));
    const selection = selectQuality(
        s.evidence.filter((f) => !holds(f).length),
        row.currentFactId,
        undefined,
        s.trailerTypes,
      ),
      e = selection.selected ?? current;
    const workflow = [
      ...selection.reasons,
      ...held,
      ...row.reviewReasons.filter((r) => r === "candidate_search_overflow"),
      ...(s.eventInvalid || s.event?.reviewRequired ? ["event_requires_review"] : []),
    ];
    const h = await ports.qualifications.lookupInTransaction(tx, e),
      classified = classify(
        e,
        h,
        s.event?.confirmedEvent ?? null,
        workflow,
        false,
        prepared.manual.reports.length > 0 &&
          row.decision !== "accepted" &&
          row.decision !== "rejected",
        await assessDamage(tx, e, h, s.evidence, row.currentFactId),
      ),
      // Violations would otherwise reject automatically despite the held revision.
      evaluation =
        held.size && classified.decision === "rejected"
          ? { ...classified, decision: "pending_review" as const }
          : classified;
    if (row.decision === "accepted" || row.decision === "rejected") {
      const effective = await latest(tx, row.id),
        basis = evaluationSnapshot(e, h, s.event?.confirmedEvent ?? null, at());
      const unchanged =
        effective &&
        !old?.pending &&
        !selection.reasons.length &&
        !held.size &&
        !s.eventInvalid &&
        !s.event?.reviewRequired &&
        e.factRevisionId === row.currentFactId &&
        evaluation.decision === row.decision &&
        basis.qualificationAssignmentId === effective.assignmentId &&
        basis.levelId === effective.levelId &&
        basis.reportingAt === effective.reportingAt &&
        basis.eventId === effective.eventId &&
        basis.attendanceRevisionId === effective.attendanceRevisionId;
      if (unchanged) {
        await ports.trips.adjudication.write(
          tx,
          row,
          { reviewHold: false, correctionPending: false, reviewReasons: [] },
          undefined,
        );
        await work(tx, row, s.hash, [], false);
        return;
      }
      // A source/proposal change cannot silently replace a confirmed fact, period or credit.
      const reasons = [
        ...new Set([...evaluation.reasons, "confirmed_facts_require_review"]),
      ].sort();
      await ports.trips.adjudication.write(
        tx,
        row,
        { reviewHold: true, correctionPending: true, reviewReasons: reasons },
        undefined,
      );
      await ports.manual.groupDecisionInTransaction(tx, row.id, null);
      await work(tx, row, s.hash, reasons, true);
      return;
    }
    if (evaluation.decision === "accepted" || evaluation.decision === "rejected") {
      await commitDecision(tx, prepared, s, e, evaluation.decision, null, null, null);
      return;
    }
    if (
      row.decision !== evaluation.decision ||
      canonicalJson(row.reviewReasons) !== canonicalJson(evaluation.reasons)
    )
      await ports.trips.adjudication.write(
        tx,
        row,
        {
          decision: evaluation.decision,
          reviewHold: evaluation.decision === "pending_review",
          reviewReasons: evaluation.reasons,
        },
        undefined,
      );
    if (evaluation.decision === "pending_review")
      await ports.manual.groupDecisionInTransaction(tx, row.id, null);
    await work(tx, row, s.hash, evaluation.reasons, evaluation.decision === "pending_review");
  }
  async function once<T extends { data: { id: string }; version: number }>(
    tx: TxContext,
    actor: Actor,
    operation: typeof tripDecisionCommands.$inferInsert.operation,
    key: string,
    value: unknown,
    fn: () => Promise<T>,
  ): Promise<T> {
    applicationId(key);
    const fingerprint = createHmac("sha256", Buffer.from(config.key, "hex"))
        .update("trip-decisions/command/v1\0")
        .update(canonicalJson(value))
        .digest(),
      where = and(
        eq(tripDecisionCommands.actorId, actor.userId),
        eq(tripDecisionCommands.operation, operation),
        eq(tripDecisionCommands.key, key),
      );
    const [old] = await c(tx).select().from(tripDecisionCommands).where(where).for("share");
    if (old) {
      if (!old.fingerprint.equals(fingerprint)) throw identityError(409, "IDEMPOTENCY_CONFLICT");
      const receipt = closed(old.result, ["kind", "id", "version", "reviewed"]),
        id = applicationId(receipt.id as string),
        version = receipt.version;
      if (
        typeof receipt.reviewed !== "boolean" ||
        typeof version !== "number" ||
        !Number.isInteger(version) ||
        version < 1
      )
        throw new Error("TRIP_RECEIPT_INVALID");
      if (receipt.kind === "decision") {
        const [decision] = await c(tx)
          .select()
          .from(tripDecisions)
          .where(eq(tripDecisions.id, id))
          .for("share");
        if (!decision) throw new Error("TRIP_RECEIPT_INVALID");
        return { data: await decisionDto(tx, decision), version } as unknown as T;
      }
      if (receipt.kind === "proposal") {
        const [proposal] = await c(tx)
          .select()
          .from(tripProposals)
          .where(eq(tripProposals.id, id))
          .for("share");
        if (!proposal) throw new Error("TRIP_RECEIPT_INVALID");
        return { data: await proposalDto(tx, proposal, receipt.reviewed), version } as unknown as T;
      }
      if (receipt.kind !== "command") throw new Error("TRIP_RECEIPT_INVALID");
      return { data: { id, version }, version } as unknown as T;
    }
    const result = await fn();
    const receipt = {
      kind: "outcome" in result.data ? "decision" : "kind" in result.data ? "proposal" : "command",
      id: result.data.id,
      version: result.version,
      reviewed: "review" in result.data && result.data.review !== null,
    };
    await c(tx).insert(tripDecisionCommands).values({
      actorId: actor.userId,
      operation,
      key,
      fingerprint,
      result: receipt,
      createdAt: at(),
    });
    return result;
  }
  function expected(row: TripState, version: number) {
    if (!Number.isInteger(version) || version < 1) throw identityError(422);
    if (row.version !== version) throw identityError(409, "VERSION_CONFLICT");
  }
  async function proposalDto(
    tx: TxContext,
    p: Proposal,
    includeReview = true,
  ): Promise<S["TripProposal"]> {
    const [savedReview] = await c(tx)
      .select()
      .from(tripProposalReviews)
      .where(eq(tripProposalReviews.proposalId, p.id))
      .for("share");
    const review = includeReview ? savedReview : undefined;
    const owners = await ports.trips.contributions.owners(tx, [p.tripId]),
      owner = owners[0];
    if (!owner) throw identityError(404);
    const evidence = await ports.manual.resolutionEvidenceInTransaction(
      tx,
      p.tripId,
      owner.ownerId,
      p.evidenceIds,
      false,
      p.id,
    );
    return {
      id: p.id,
      revisionId: p.revisionId,
      tripId: p.tripId,
      kind: p.kind,
      correctionRequestId: p.correctionRequestId,
      createdAt: p.createdAt,
      authorId: p.authorId,
      baseTripVersion: p.baseTripVersion,
      baseFactRevisionId: p.baseFactId,
      reason: p.reason,
      evidence,
      changes: p.changes as S["ResolutionChanges"] | null,
      eventAssociation:
        p.eventId && p.eventRevisionId
          ? {
              eventId: p.eventId,
              eventRevisionId: p.eventRevisionId,
              attendanceRevisionId: p.attendanceRevisionId,
            }
          : null,
      state: review ? (review.outcome === "approve" ? "approved" : "rejected") : "pending",
      review: review
        ? {
            decision: review.outcome,
            reviewedRevisionId: review.reviewedRevisionId,
            reason: review.reason,
            reviewerId: review.actorId,
            decidedAt: review.decidedAt,
          }
        : null,
    };
  }
  async function review(actor: Actor, id: string): Promise<{ data: S["Review"]; version: number }>;
  async function review(
    actor: Actor,
    id: string,
    stage3: true,
  ): Promise<{ data: S["TripStage3Review"]; version: number }>;
  async function review(
    actor: Actor,
    id: string,
    stage3 = false,
  ): Promise<{ data: S["Review"] | S["TripStage3Review"]; version: number }> {
    return run(async (tx) => {
      if (stage3) await ports.identity.authorizeInTransaction(tx, actor, "trips.review");
      // Legacy reviewer authors can inspect their own trip review workspace.
      const prepared = await prepare(tx, id, actor, false);
      await ports.identity.authorizeInTransaction(tx, actor, "trips.review");
      const { members, manual } = prepared;
      if (stage3 && prepared.row.ownerId === actor.userId)
        throw identityError(403, "SELF_REVIEW_FORBIDDEN");
      let row = prepared.row;
      const s = await support(tx, row, members);
      const [reviewedSupport] = await c(tx)
        .select()
        .from(tripReviewWork)
        .where(eq(tripReviewWork.tripId, row.id))
        .for("update");
      if (!reviewedSupport?.supportHash.equals(s.hash)) {
        row = await ports.trips.adjudication.write(tx, row, {}, undefined);
        await work(tx, row, s.hash, row.reviewReasons, true);
      }
      const correction = await heldDamageCorrection(tx, row, members, s);
      const corrected = correction?.mode === "direct" ? correction.fact : null;
      const needsResolution = correction?.mode === "resolution";
      const selection = selectQuality(s.evidence, row.currentFactId, undefined, s.trailerTypes);
      const e =
        corrected ??
        (needsResolution ? correction.retained : null) ??
        selection.selected ??
        s.evidence.find((f) => f.factRevisionId === row.currentFactId);
      if (!e) throw identityError(409);
      const telemetry = stage3
        ? needsResolution
          ? correction.fact
          : (corrected ?? selectTelemetry(s.evidence, row.currentFactId))
        : null;
      const reviewed = needsResolution ? correction.retained : (telemetry ?? e);
      const decidedAt = at();
      // An accept would confirm the measured distance and recorded times: check that projection.
      const confirmed =
        reviewed === e
          ? await confirmable(tx, prepared, actor, e, correction, decidedAt, "share")
          : null;
      const evaluated = confirmed ? confirmedEvidence(e, confirmed) : reviewed;
      const confirmedAt = await confirmation(tx, row, evaluated, decidedAt),
        h = await ports.qualifications.lookupInTransaction(tx, evaluated, confirmedAt),
        blocked = manual.reports.some((r) => r.ownerId === actor.userId)
          ? ["self_review_forbidden"]
          : [];
      const event = s.event?.confirmedEvent ?? null;
      const context = {
        hasTelemetrySource: s.evidence.some((f) => f.provider === "ets2telemetry"),
        eventInvalid: s.eventInvalid,
        eventReviewRequired: !!s.event?.reviewRequired,
      };
      const assessed = await assessDamage(tx, evaluated, h, s.evidence, row.currentFactId);
      const damage =
        needsResolution && assessed
          ? {
              ...assessed,
              evidence: telemetryDamage(correction.fact),
              factRevisionId: correction.fact.factRevisionId,
            }
          : assessed;
      const allowed = acceptance(evaluated, h, event, context, damage);
      let ownMode = allowed;
      if (reviewed !== e) {
        const ownHistory = await ports.qualifications.lookupInTransaction(
          tx,
          e,
          await confirmation(tx, row, e, decidedAt),
        );
        ownMode = acceptance(
          e,
          ownHistory,
          event,
          context,
          await assessDamage(tx, e, ownHistory, s.evidence, row.currentFactId),
        );
      }
      const shared = {
        factRevisionId: e.factRevisionId,
        evaluation: evaluationSnapshot(evaluated, h, event, confirmedAt),
        qualificationCheck: (await qualificationView(
          tx,
          actor,
          row,
          async () => qualificationSnapshot(evaluated, h, event, damage),
          !row.reviewHold && !row.correctionPending,
        )) as S["QualificationCheck"],
        acceptance: {
          mode:
            (correction && !corrected) ||
            allowed.mode === "unavailable" ||
            ownMode.mode === "unavailable"
              ? ("unavailable" as const)
              : allowed.mode,
          blockedReasonCodes: [
            ...new Set([
              ...allowed.blockedReasonCodes,
              ...ownMode.blockedReasonCodes,
              ...(correction && !corrected ? ["confirmed_facts_require_review"] : []),
            ]),
          ].sort(),
          ...(confirmed && {
            confirmation: {
              reasonCodes: confirmed.reasonCodes,
              creditedDistanceM: confirmed.changes.actualDistanceM,
              actualStartAt: evaluated.start.utc as string,
              actualCompletedAt: evaluated.end.utc as string,
            },
          }),
        },
        canDecide: blocked.length === 0 && !needsResolution,
        blockedReasonCodes: needsResolution
          ? [...blocked, "confirmed_facts_require_review"]
          : blocked,
      };
      const trip = await privateProjection(tx, row, actor);
      const correctionReview = await reviewCorrection(tx, prepared, row, s, shared.acceptance);
      if (stage3) {
        const damage = telemetry?.cargoDamageFraction;
        const fraction = damage?.status === "known" ? Number(damage.value) : NaN;
        const normalized =
          telemetry && (await ports.trips.projectReviewSourceInTransaction(tx, telemetry));
        const data: S["TripStage3Review"] = {
          ...shared,
          summary: ports.trips.reviewQueueTrip(trip.summary, row.createdAt, row.number),
          effectiveFacts: trip.effectiveFacts ?? null,
          decisions: trip.decisions,
          pendingProposalId: trip.pendingProposalId,
          reviewReasonCodes: trip.reviewReasonCodes,
          correction: trip.correction ?? null,
          correctionReview,
          sources: {
            manual: trip.manualRevision
              ? { manualRevision: trip.manualRevision, evidence: trip.evidence }
              : null,
            telemetry:
              telemetry && normalized
                ? {
                    facts: safeSourceFacts(telemetry),
                    normalizedFacts: {
                      ...normalized,
                      provider: "ets2telemetry",
                      sourceRecordId: telemetry.sourceRecordId,
                      cargoDamagePercent: fraction >= 0 && fraction <= 1 ? fraction * 100 : null,
                    },
                  }
                : null,
          },
        };
        return { data, version: row.version };
      }
      return {
        data: {
          ...shared,
          trip,
          facts: safeSourceFacts(e),
          correctionReview,
        } satisfies S["Review"],
        version: row.version,
      };
    });
  }

  async function privateProjection(
    tx: TxContext,
    row: TripState,
    actor: Actor,
  ): Promise<S["TripPrivate"]> {
    const groupMembers = await ports.trips.groups.members(tx, [row.id], "share"),
      memberIds = groupMembers.map((t) => t.id);
    const projection = (await ports.manual.projectionInTransaction(tx, [row.id])).get(row.id),
      decisions = await c(tx)
        .select()
        .from(tripDecisions)
        .where(inArray(tripDecisions.tripId, memberIds))
        .orderBy(desc(tripDecisions.decidedAt), desc(tripDecisions.id))
        .limit(100)
        .for("share");
    const pending = await c(tx)
      .select({ id: tripProposals.id })
      .from(tripProposals)
      .leftJoin(tripProposalReviews, eq(tripProposalReviews.proposalId, tripProposals.id))
      .where(
        and(
          inArray(tripProposals.tripId, memberIds),
          sql`${tripProposalReviews.proposalId} IS NULL`,
        ),
      )
      .orderBy(desc(tripProposals.createdAt), desc(tripProposals.id))
      .limit(1)
      .for("share");
    // One bounded batch (at most 100 decisions) for every reviewer in the history.
    const people = await reviewers(tx, decisions);
    const summary = await ports.trips.privateSummaryInTransaction(tx, row.id, actor, projection);
    const context = await correctionContext(
      tx,
      row,
      groupMembers,
      {
        manual: !!projection?.manualRevision,
        telemetry: summary.sourceKinds.includes("ets2telemetry"),
      },
      actor,
      "share",
    );
    return {
      view: "private",
      summary,
      ...(await ports.trips.privateFactsInTransaction(
        tx,
        row.id,
        projection?.manualRevision ?? null,
      )),
      qualificationCheck: await qualificationView(tx, actor, row, async () => {
        if (!row.currentFactId) return null;
        const e = (await ports.trips.adjudication.facts(tx, [row.currentFactId], true)).get(
          row.currentFactId,
        )?.evidence;
        if (!e) return null;
        const [association] = await c(tx)
          .select()
          .from(tripEventAssociations)
          .where(eq(tripEventAssociations.tripId, row.id))
          .for("share");
        let event: Awaited<ReturnType<Events["currentAssociationInTransaction"]>> | null = null;
        if (association)
          try {
            event = await ports.events.currentAssociationInTransaction(tx, {
              eventId: association.eventId,
              memberId: row.ownerId,
              game: row.game,
            });
          } catch (error) {
            if ((error as { statusCode?: number }).statusCode !== 409) throw error;
          }
        const h = await ports.qualifications.lookupInTransaction(
          tx,
          e,
          await confirmation(tx, row, e, at()),
        );
        const evidence =
          e.provider === "manual" ? await ports.trips.reconciliation.evidence(tx, memberIds) : [];
        const damage = await assessDamage(tx, e, h, evidence, row.currentFactId);
        return qualificationSnapshot(e, h, event?.confirmedEvent ?? null, damage);
      }),
      manualRevision: projection?.manualRevision ?? null,
      evidence: projection?.evidence ?? [],
      decisions: await Promise.all(decisions.map((d) => decisionDto(tx, d, people))),
      pendingProposalId: pending[0]?.id ?? null,
      reviewReasonCodes: row.reviewReasons,
      correction: context
        ? {
            baseFactRevisionId: context.base.factRevisionId,
            fields: correctionFacts(context.base),
            canPropose: context.canPropose,
          }
        : null,
    };
  }
  /**
   * Correction state of a canonical trip (VTC-169). Telemetry trips without a manual report can be
   * corrected while waiting for review or after a return for fixes, accepted manual-only reports
   * after acceptance; mixed groups use the manual revise flow and accepted telemetry is final.
   * Editability follows the current fact, never reason codes.
   */
  async function correctionContext(
    tx: TxContext,
    row: TripState,
    members: TripState[],
    group: { manual: boolean; telemetry: boolean },
    actor?: Actor,
    lock: true | "share" = true,
  ) {
    if (!row.currentFactId) return null;
    const base = (await ports.trips.adjudication.facts(tx, [row.currentFactId], true)).get(
      row.currentFactId,
    )?.evidence;
    if (!base) return null;
    const fields = editableFields(base);
    const decision = await latest(tx, row.id);
    const author =
      !!actor &&
      row.ownerId === actor.userId &&
      actor.capabilities.includes("trips.submit_own") &&
      row.outcome !== "open";
    const telemetryOnly = !group.manual && base.provider === "ets2telemetry";
    const manualOnly = group.manual && !group.telemetry && base.provider === "manual";
    const state = telemetryOnly
      ? fields.length > 0 &&
        (row.decision === "pending_review" ||
          (row.decision === "rejected" && returnedForFixes(decision)))
      : manualOnly && row.decision === "accepted";
    const canPropose = author && state && !(await hasPendingProposal(tx, members, lock));
    return {
      base,
      fields,
      canPropose,
      canReturn: group.manual || fields.length > 0,
      final: row.decision === "rejected" && finalRejection(decision),
    };
  }
  /** Reviewer-only correction context of a review read (VTC-169). */
  async function reviewCorrection(
    tx: TxContext,
    prepared: Awaited<ReturnType<typeof prepare>>,
    row: TripState,
    s: Awaited<ReturnType<typeof support>>,
    shown: { mode: S["ReviewAcceptance"]["mode"]; blockedReasonCodes: string[] },
  ): Promise<S["TripCorrectionReview"]> {
    const group = {
      manual: prepared.manual.reports.length > 0,
      telemetry: s.evidence.some((f) => f.provider === "ets2telemetry"),
    };
    const context = await correctionContext(tx, row, prepared.members, group);
    const [pending] = await c(tx)
      .select({ derivedFactId: tripProposals.derivedFactId })
      .from(tripProposals)
      .leftJoin(tripProposalReviews, eq(tripProposalReviews.proposalId, tripProposals.id))
      .where(
        and(
          inArray(
            tripProposals.tripId,
            prepared.members.map((t) => t.id),
          ),
          sql`${tripProposalReviews.proposalId} IS NULL`,
        ),
      )
      .orderBy(desc(tripProposals.createdAt), desc(tripProposals.id))
      .limit(1)
      .for("share");
    const derived = pending?.derivedFactId
      ? (await ports.trips.adjudication.facts(tx, [pending.derivedFactId], true)).get(
          pending.derivedFactId,
        )?.evidence
      : undefined;
    let proposalAcceptance: S["ReviewAcceptance"] | null = null;
    if (derived) {
      const h = await ports.qualifications.lookupInTransaction(
        tx,
        derived,
        await confirmation(tx, row, derived, at()),
      );
      const result = acceptance(derived, h, s.event?.confirmedEvent ?? null, {
        hasTelemetrySource: group.telemetry,
        eventInvalid: s.eventInvalid,
        eventReviewRequired: !!s.event?.reviewRequired,
      });
      proposalAcceptance = { mode: result.mode, blockedReasonCodes: result.blockedReasonCodes };
    }
    return {
      canReturn: context?.canReturn ?? group.manual,
      blockedOnlyByEditable:
        !group.manual &&
        shown.mode === "unavailable" &&
        blockedOnlyByEditable(shown.blockedReasonCodes, context?.fields ?? []),
      proposalAcceptance,
      clientReasonCodes: clientReasonCodes(selectTelemetry(s.evidence, row.currentFactId)),
    };
  }
  async function groupSources(tx: TxContext, members: TripState[], manualReports: number) {
    const evidence = await ports.trips.reconciliation.evidence(
      tx,
      members.map((t) => t.id),
    );
    return {
      manual: manualReports > 0,
      telemetry: evidence.some((e) => e.provider === "ets2telemetry"),
    };
  }
  async function proposal(
    tx: TxContext,
    prepared: Awaited<ReturnType<typeof prepare>>,
    actor: Actor,
    raw: ResolutionValue | null,
    eventId: string | null,
  ) {
    const { row, members } = prepared;
    if (!row.currentFactId) throw identityError(409);
    const s = await support(tx, row, members, eventId ?? undefined);
    // A held damage change (VTC-171) bases the correction on the latest same-source revision.
    const correction = await heldDamageCorrection(tx, row, members, s);
    const base =
      correction && correction.mode !== "blocked"
        ? correction.fact
        : s.evidence.find((e) => e.factRevisionId === row.currentFactId);
    if (!base || correction?.mode === "blocked") throw identityError(409, "RESOLUTION_REQUIRED");
    const id = newId(),
      revisionId = newId(),
      createdAt = at();
    // An author correction's evidence was validated by Manual Reports in this transaction.
    const evidenceIds = raw?.evidenceIds ?? [];
    const derived = raw
      ? await ports.trips.adjudication.derive(
          tx,
          row,
          base,
          revisionId,
          actor.userId,
          raw,
          createdAt,
        )
      : undefined;
    if (
      correction?.mode === "resolution" &&
      (!derived ||
        !ports.trips.adjudication.preservesDamageResolution(correction.retained, derived))
    )
      throw identityError(409, "RESOLUTION_REQUIRED");
    const changed = await ports.trips.adjudication.write(
      tx,
      row,
      {
        reviewHold: true,
        correctionPending: row.decision === "accepted" || row.correctionPending,
        ...(raw
          ? { reviewReasons: [...new Set([...row.reviewReasons, "proposal_pending"])].sort() }
          : {}),
      },
      undefined,
    );
    await ports.manual.groupDecisionInTransaction(tx, row.id, null);
    const {
      reason: explanation,
      evidenceIds: _ids,
      ...changes
    } = raw ?? { reason: "Event association requires review", evidenceIds: [] };
    await c(tx)
      .insert(tripProposals)
      .values({
        id,
        revisionId,
        tripId: row.id,
        kind: raw ? "resolution" : "correction_request",
        correctionRequestId: null,
        authorId: actor.userId,
        baseTripVersion: changed.version,
        baseFactId: base.factRevisionId,
        derivedFactId: derived?.factRevisionId ?? null,
        resolutionId: raw ? revisionId : null,
        supportHash: await proposalSupportHash(tx, row, s.hash, derived),
        reason: reason(explanation),
        evidenceIds,
        changes: raw ? changes : null,
        eventId,
        eventRevisionId: eventId ? (s.event?.eventRevisionId ?? null) : null,
        attendanceRevisionId: eventId ? (s.event?.attendanceRevisionId ?? null) : null,
        createdAt,
      });
    await work(tx, changed, s.hash, ["proposal_pending"], true);
    // An event association is recorded as before; an author correction is audited by Manual
    // Reports as the author's request (no staff review happened).
    if (!raw)
      await audit.append(tx, {
        actorKind: "user",
        actorId: actor.userId,
        operation: "report.reviewed",
        subjectKind: "trip",
        subjectId: row.id,
        occurredAt: createdAt,
        reason: "staff_review",
      });
    return { id, version: changed.version };
  }
  async function reviewProposal(
    tx: TxContext,
    prepared: Awaited<ReturnType<typeof prepare>>,
    actor: Actor,
    p: Proposal,
    value: S["ProposalDecisionInput"],
  ) {
    const { row, members } = prepared;
    // Nobody reviews their own trip or proposal, in either review mode (VTC-169).
    if (
      members.some((member) => member.id === p.tripId) &&
      [p.authorId, row.ownerId].includes(actor.userId)
    )
      throw identityError(403, "SELF_REVIEW_FORBIDDEN");
    // A text-only author request without changes (released before VTC-169) can only be declined.
    if (
      value.decision === "approve" &&
      p.kind === "correction_request" &&
      p.correctionRequestId !== null &&
      p.derivedFactId === null &&
      p.eventId === null
    )
      throw identityError(409);
    if (value.tripDecision) {
      // The trip decision replaces the effective result: never an accepted one, and a return
      // needs something the author can correct.
      if (row.decision === "accepted") throw identityError(409);
      if (value.tripDecision === RETURNED_FOR_FIXES) {
        const context = await correctionContext(
          tx,
          row,
          members,
          await groupSources(tx, members, prepared.manual.reports.length),
        );
        if (!context?.canReturn) throw identityError(409);
      }
    }
    if (
      !members.some((member) => member.id === p.tripId) ||
      p.revisionId !== value.reviewedRevisionId ||
      (value.decision === "approve" && (p.tripId !== row.id || p.baseTripVersion !== row.version))
    )
      throw identityError(409, "VERSION_CONFLICT");
    const [old] = await c(tx)
      .select()
      .from(tripProposalReviews)
      .where(eq(tripProposalReviews.proposalId, p.id))
      .for("share");
    if (old) throw identityError(409, "VERSION_CONFLICT");
    const s = await support(tx, row, members, p.eventId ?? undefined);
    const correction =
      value.decision === "approve" ? await heldDamageCorrection(tx, row, members, s) : null;
    const corrected = correction && correction.mode !== "blocked" ? correction.fact : null;
    if (
      value.decision === "approve" &&
      (p.baseFactId !== (corrected?.factRevisionId ?? row.currentFactId) ||
        correction?.mode === "blocked")
    )
      throw identityError(409, "VERSION_CONFLICT");
    const derived = p.derivedFactId
      ? (await ports.trips.adjudication.facts(tx, [p.derivedFactId], true)).get(p.derivedFactId)
          ?.evidence
      : undefined;
    if (p.derivedFactId && !derived) throw identityError(409, "VERSION_CONFLICT");
    if (
      correction?.mode === "resolution" &&
      (!derived ||
        !ports.trips.adjudication.preservesDamageResolution(correction.retained, derived))
    )
      throw identityError(409, "RESOLUTION_REQUIRED");
    const currentHash = await proposalSupportHash(tx, row, s.hash, derived);
    if (value.decision === "approve" && !p.supportHash.equals(currentHash))
      throw identityError(409, "VERSION_CONFLICT");
    const decidedAt = at(),
      closedProposals = [p];
    if (p.correctionRequestId) {
      if (value.decision === "approve")
        await ports.manual.correctionRequestInTransaction(tx, actor, row.id, p.correctionRequestId);
      const terminalized = await ports.manual.completeCorrectionInTransaction(
        tx,
        actor,
        row.id,
        p.correctionRequestId,
        value.decision === "approve" ? "resolved" : "declined",
        reason(value.reason),
        decidedAt,
      );
      if (terminalized) {
        const origins = await c(tx)
          .select({ proposal: tripProposals })
          .from(tripProposals)
          .leftJoin(tripProposalReviews, eq(tripProposalReviews.proposalId, tripProposals.id))
          .where(
            and(
              eq(tripProposals.correctionRequestId, p.correctionRequestId),
              eq(tripProposals.kind, "correction_request"),
              sql`${tripProposalReviews.proposalId} IS NULL`,
            ),
          )
          .for("share");
        for (const { proposal: origin } of origins)
          if (origin.id !== p.id) {
            await c(tx)
              .insert(tripProposalReviews)
              .values({
                proposalId: origin.id,
                actorId: actor.userId,
                outcome: value.decision,
                reviewedRevisionId: origin.revisionId,
                reason: reason(value.reason),
                decidedAt,
              });
            closedProposals.push(origin);
          }
      }
    }
    await c(tx)
      .insert(tripProposalReviews)
      .values({
        proposalId: p.id,
        actorId: actor.userId,
        outcome: value.decision,
        reviewedRevisionId: value.reviewedRevisionId,
        reason: reason(value.reason),
        decidedAt,
      });
    let result: { data: S["Decision"]; version: number } | undefined,
      reviewVersion = row.version;
    if (value.decision === "approve") {
      if (p.eventId) {
        if (
          s.eventInvalid ||
          s.event?.reviewRequired ||
          (s.event?.eventRevisionId ?? null) !== p.eventRevisionId ||
          (s.event?.attendanceRevisionId ?? null) !== p.attendanceRevisionId
        )
          throw identityError(409, "VERSION_CONFLICT");
        await c(tx)
          .insert(tripEventAssociations)
          .values({ tripId: row.id, eventId: p.eventId })
          .onDuplicateKeyUpdate({ set: { eventId: p.eventId } });
      }
      const e =
        derived ??
        (await ports.trips.adjudication.facts(tx, [p.derivedFactId ?? p.baseFactId], true)).get(
          p.derivedFactId ?? p.baseFactId,
        )?.evidence;
      if (!e) throw identityError(409);
      await ports.manual.resolutionEvidenceInTransaction(
        tx,
        row.id,
        row.ownerId,
        p.evidenceIds,
        true,
        p.id,
      );
      const h = await ports.qualifications.lookupInTransaction(
          tx,
          e,
          await confirmation(tx, row, e, decidedAt),
        ),
        damage = await assessDamage(tx, e, h, s.evidence, row.currentFactId),
        outcome = classify(e, h, s.event?.confirmedEvent ?? null, [], true, false, damage);
      if (outcome.decision !== "accepted" && outcome.decision !== "rejected")
        throw identityError(409, "RESOLUTION_REQUIRED");
      result = await commitDecision(
        tx,
        prepared,
        corrected ? { ...s, correctedTelemetry: corrected } : s,
        e,
        outcome.decision,
        reason(value.reason),
        actor,
        p.revisionId,
        false,
        p.baseFactId,
      );
    } else if (value.tripDecision) {
      // Return or reject the trip itself on its current revision, in the same transaction.
      const current = await support(tx, row, members);
      const e =
        selectQuality(current.evidence, row.currentFactId, undefined, current.trailerTypes)
          .selected ?? current.evidence.find((f) => f.factRevisionId === row.currentFactId);
      if (!e) throw identityError(409);
      result = await commitDecision(
        tx,
        prepared,
        current,
        e,
        "rejected",
        reason(value.reason),
        actor,
        prepared.manual.reports.find((r) => r.revisionId)?.revisionId ?? e.factRevisionId,
        false,
        undefined,
        value.tripDecision === RETURNED_FOR_FIXES ? [RETURNED_FOR_FIXES] : [],
      );
    } else {
      const effective =
        row.decision === "accepted" || row.decision === "rejected"
          ? await latest(tx, row.id)
          : undefined;
      const retained = await support(tx, row, members);
      const pending = await hasPendingProposal(tx, members),
        sourceReview = effective
          ? retained.evidence.some(
              (e) =>
                e.factRevisionId !== row.currentFactId &&
                !effective.supportingFacts.includes(e.factRevisionId),
            ) ||
            retained.eventInvalid ||
            !!retained.event?.reviewRequired ||
            (effective.eventId !== null &&
              (retained.event?.eventRevisionId !== effective.eventRevisionId ||
                retained.event?.attendanceRevisionId !== effective.attendanceRevisionId))
          : row.decision === "pending_review";
      const reasons = [
          ...(pending ? ["proposal_pending"] : []),
          ...(sourceReview ? ["source_evidence_requires_review"] : []),
          ...row.reviewReasons.filter((r) => r === "candidate_search_overflow"),
        ],
        remains = reasons.length > 0;
      const changed = await ports.trips.adjudication.write(
        tx,
        row,
        {
          reviewHold: remains,
          correctionPending: remains,
          reviewReasons: reasons,
        },
        undefined,
        true,
      );
      await ports.manual.groupDecisionInTransaction(tx, row.id, remains ? null : decidedAt);
      reviewVersion = changed.version;
      if (effective) result = { data: await decisionDto(tx, effective), version: changed.version };
      await audit.append(tx, {
        actorKind: "user",
        actorId: actor.userId,
        operation: "report.reviewed",
        subjectKind: "trip",
        subjectId: row.id,
        occurredAt: decidedAt,
        reason: "staff_review",
      });
      await work(
        tx,
        changed,
        (await support(tx, changed, await ports.trips.groups.members(tx, [changed.id], true))).hash,
        reasons,
        remains,
      );
    }

    const version = result?.version ?? reviewVersion;
    for (const closed of closedProposals) {
      const eventId = newId();
      await outbox.append(tx, {
        eventId,
        type: "trip.proposal_reviewed",
        schemaVersion: 1,
        aggregate: { kind: "trip", id: row.id, version },
        occurredAt: decidedAt,
        correlationId: eventId,
        causationId: null,
        data: { proposalId: closed.id, reviewedRevisionId: closed.revisionId },
      });
    }
    return { data: result?.data ?? (await proposalDto(tx, p)), version };
  }
  const reference = (value: unknown) => {
    const r = closed(value, ["eventId", "generation", "cursor"]);
    if (r.eventId !== null) applicationId(r.eventId as string);
    if (r.cursor !== null) applicationId(r.cursor as string);
    if (typeof r.generation !== "number" || !Number.isSafeInteger(r.generation) || r.generation < 0)
      throw new Error("INVALID_TRIP_REEVALUATION_REFERENCE");
    return r as { eventId: string | null; generation: number; cursor: string | null };
  };
  let queue: ReturnType<typeof createQueue>;
  async function enqueue(tx: TxContext, ref: ReturnType<typeof reference>) {
    await queue.enqueue(tx, {
      kind: "trips.reevaluate",
      schemaVersion: 1,
      consumer: "trip-reevaluation-v1",
      effectKey: `${ref.eventId ?? "catchup"}:${ref.generation}:${ref.cursor ?? "start"}`,
      eventId: null,
      reference: ref,
      availableAt: at(),
      maxAttempts: 5,
    });
  }
  const handler: Handler = {
    kind: "trips.reevaluate",
    consumer: "trip-reevaluation-v1",
    version: 1,
    mode: "local",
    validate: reference,
    async local(tx, value) {
      try {
        const ref = reference(value);
        await ports.identity.qualificationContextInTransaction(tx, []);
        if (ref.eventId) {
          const generation = await ports.events.tripInvalidationInTransaction(tx, ref.eventId);
          if (generation.generation !== ref.generation) return;
          const rows = await c(tx)
            .select({ id: tripEventAssociations.tripId })
            .from(tripEventAssociations)
            .where(
              and(
                eq(tripEventAssociations.eventId, ref.eventId),
                ref.cursor ? sql`${tripEventAssociations.tripId}>${ref.cursor}` : undefined,
              ),
            )
            .orderBy(tripEventAssociations.tripId)
            .limit(26);
          for (const row of rows.slice(0, 25)) await assess(tx, row.id);
          if (rows.length > 25) await enqueue(tx, { ...ref, cursor: rows[24]?.id ?? null });
        } else {
          const [state] = await c(tx)
            .select()
            .from(tripDecisionCatchup)
            .where(eq(tripDecisionCatchup.id, 1))
            .for("update");
          if (
            !state ||
            state.complete ||
            state.generation !== ref.generation ||
            state.cursor !== ref.cursor
          )
            return;
          const rows = await ports.trips.adjudication.catchup(tx, ref.cursor, 26);
          for (const row of rows.slice(0, 25)) await assess(tx, row.id);
          const cursor = rows.slice(0, 25).at(-1)?.id ?? state.cursor,
            complete = rows.length <= 25;
          await c(tx)
            .update(tripDecisionCatchup)
            .set({ cursor, complete })
            .where(eq(tripDecisionCatchup.id, 1));
          if (!complete) await enqueue(tx, { ...ref, cursor });
        }
      } catch (error) {
        if ((error as { statusCode?: number })?.statusCode === 503) throw new RetryableJobError();
        throw error;
      }
    },
  };
  queue = createQueue(unit, [handler]);
  return {
    config,
    handler,
    assessInTransaction: assess,
    async notificationDecisionInTransaction(tx: TxContext, id: string) {
      const [row] = await c(tx)
        .select({
          tripId: tripDecisions.tripId,
          outcome: tripDecisions.outcome,
          sequence: tripDecisions.sequence,
        })
        .from(tripDecisions)
        .where(eq(tripDecisions.id, applicationId(id)))
        .for("share");
      if (!row) throw new Error("NOTIFICATION_DECISION_MISSING");
      const root = await ports.trips.notificationStateInTransaction(tx, row.tripId),
        current = await latest(tx, root.id);
      return { ...row, current: current?.id === id && root.decision === row.outcome };
    },
    async notificationCurrentDecisionsInTransaction(tx: TxContext, canonicalTripIds: string[]) {
      if (canonicalTripIds.length > 100) throw new Error("NOTIFICATION_DECISION_BOUND_EXCEEDED");
      const result = new Map<string, { id: string; outcome: Decision["outcome"] }>();
      // Canonical IDs come from the owning Trips read facade. Each indexed latest lookup reads
      // one immutable decision, rather than materializing every historical revision in a group.
      for (const id of [...new Set(canonicalTripIds.map(applicationId))].sort()) {
        const current = await latest(tx, id);
        if (current) result.set(id, { id: current.id, outcome: current.outcome });
      }
      return result;
    },
    // Whether the author may still fix a rejected trip: a final human rejection refuses it.
    async fixAllowedInTransaction(tx: TxContext, id: string) {
      const root = await ports.trips.groups.resolve(tx, id, true);
      return root.decision !== "rejected" || !finalRejection(await latest(tx, root.id));
    },
    // A driver correction notifies reviewers only while its proposal is unreviewed.
    async notificationProposalInTransaction(tx: TxContext, proposalId: string, tripId: string) {
      const [p] = await c(tx)
        .select({ tripId: tripProposals.tripId })
        .from(tripProposals)
        .where(eq(tripProposals.id, applicationId(proposalId)))
        .for("share");
      if (!p || p.tripId !== tripId) throw new Error("NOTIFICATION_PROPOSAL_REFERENCE_CONFLICT");
      const [review] = await c(tx)
        .select({ id: tripProposalReviews.proposalId })
        .from(tripProposalReviews)
        .where(eq(tripProposalReviews.proposalId, applicationId(proposalId)))
        .for("share");
      return !review;
    },
    async eventChangedInTransaction(tx: TxContext, eventId: string, generation: number) {
      await enqueue(tx, { eventId, generation, cursor: null });
      await ports.events.acknowledgeTripInvalidationInTransaction(tx, eventId, generation);
    },
    async catchup() {
      await run(async (tx) => {
        await ports.identity.qualificationContextInTransaction(tx, []);
        const invalidations = await ports.events.pendingTripInvalidationsInTransaction(tx, 25);
        for (const pending of invalidations) {
          await enqueue(tx, {
            eventId: pending.eventId,
            generation: pending.generation,
            cursor: null,
          });
          await ports.events.acknowledgeTripInvalidationInTransaction(
            tx,
            pending.eventId,
            pending.generation,
          );
        }
        const [old] = await c(tx)
          .select()
          .from(tripDecisionCatchup)
          .where(eq(tripDecisionCatchup.id, 1))
          .for("update");
        if (old && (!old.complete || !(await ports.trips.adjudication.hasPendingAssessment(tx))))
          return;
        if ((old?.generation ?? 0) >= 2147483647)
          throw new Error("TRIP_CATCHUP_GENERATION_EXHAUSTED");
        const generation = (old?.generation ?? 0) + 1;
        await c(tx)
          .insert(tripDecisionCatchup)
          .values({ id: 1, generation, cursor: null, complete: false })
          .onDuplicateKeyUpdate({ set: { generation, cursor: null, complete: false } });
        await enqueue(tx, { eventId: null, generation, cursor: null });
      });
    },
    async authorize(actor: Actor, review = false) {
      await run((tx) =>
        ports.identity.authorizeInTransaction(tx, actor, review ? "trips.review" : "company.read"),
      );
    },
    async eventAssociationsInTransaction(tx: TxContext, tripIds: string[]) {
      if (tripIds.length > 100) throw new Error("TRIP_ASSOCIATION_BATCH_BOUND_EXCEEDED");
      if (!tripIds.length) return new Map<string, string>();
      const rows = await c(tx)
        .select({ tripId: tripEventAssociations.tripId, eventId: tripEventAssociations.eventId })
        .from(tripEventAssociations)
        .where(inArray(tripEventAssociations.tripId, tripIds))
        .for("share");
      return new Map(rows.map((row) => [row.tripId, row.eventId]));
    },
    async eventAttendanceTripIdsInTransaction(
      tx: TxContext,
      actor: Actor,
      eventId: string,
      game: TripState["game"],
      memberIds: string[],
    ) {
      if (!memberIds.length) return new Map<string, string>();
      const roots = await ports.trips.eventAttendanceRootsInTransaction(tx, actor, game, memberIds);
      // Only the current root's committed association qualifies. If a member has
      // multiple eligible trips, the lowest canonical UUID is the stable tie-break.
      const rows = await c(tx)
        .select({
          memberId: roots.ownerId,
          tripId: sql<string>`MIN(${tripEventAssociations.tripId})`.mapWith(
            tripEventAssociations.tripId,
          ),
        })
        .from(tripEventAssociations)
        .innerJoin(roots, eq(roots.tripId, tripEventAssociations.tripId))
        .where(eq(tripEventAssociations.eventId, applicationId(eventId)))
        .groupBy(roots.ownerId);
      return new Map(rows.map((row) => [row.memberId, row.tripId]));
    },
    async privateProjectionInTransaction(tx: TxContext, id: string, actor: Actor) {
      const row = await ports.trips.groups.resolve(tx, id, "share");
      return privateProjection(tx, row, actor);
    },
    review,
    reviewStage3: (actor: Actor, id: string) => review(actor, id, true),
    reviewQueue,
    async repairReviewQueueInTransaction(tx: TxContext, after?: string, verify = false) {
      if (config.dispatchReviewStage3Enabled)
        throw new Error("DISPATCH_REVIEW_REPAIR_REQUIRES_FLAG_OFF");
      if (after !== undefined) applicationId(after);
      await ports.identity.qualificationContextInTransaction(tx, []);
      const repair = ports.trips.reviewQueueRepair;
      const rows = await repair.page(tx, after, 26);
      const batch = rows.slice(0, 25);
      if (batch.length)
        await ports.identity.qualificationContextInTransaction(
          tx,
          batch.map(({ ownerId }) => ownerId),
        );
      let mismatches = 0;
      for (const { id } of batch) {
        const invalid = await repair.apply(tx, id, verify, async (row) => {
          if (row.decision !== "pending_review" || row.correctionPending || !row.currentFactId)
            return null;
          const members = await ports.trips.groups.members(tx, [row.id], true);
          if (members.length !== 1) return null;
          const sources = await ports.trips.reconciliation.matchingEvidence(tx, [row.id]);
          if (!sources.complete || sources.facts.length !== 1) return null;
          const fact = sources.facts[0];
          if (fact?.provider !== "manual" || fact.factRevisionId !== row.currentFactId) return null;
          const submitted = await ports.manual.reviewQueueSubmissionInTransaction(tx, row.id);
          if (!submitted || submitted.sourceRecordId !== fact.sourceRecordId) return null;
          const [proposal] = await c(tx)
            .select({ id: tripProposals.id })
            .from(tripProposals)
            .where(eq(tripProposals.tripId, row.id))
            .limit(1)
            .for("share");
          if (proposal) return null;
          const decision = await latest(tx, row.id);
          if (!decision)
            return ports.manual.firstReviewSubmissionInTransaction(tx, submitted.reportId);
          if (
            decision.outcome === "rejected" &&
            decision.actorId &&
            decision.reviewedRevisionId &&
            decision.reviewedRevisionId !== submitted.id
          )
            return ports.manual.firstReviewSubmissionInTransaction(tx, submitted.reportId, {
              id: decision.reviewedRevisionId,
              at: decision.decidedAt,
            });
          return null;
        });
        if (invalid) mismatches++;
      }
      return {
        processed: batch.length,
        mismatches,
        nextCursor: rows.length > batch.length ? (batch.at(-1)?.id ?? null) : null,
      };
    },
    async decide(
      actor: Actor,
      id: string,
      key: string,
      version: number,
      raw: S["DecisionInput"] | S["TripStage3DecisionInput"],
      stage3 = false,
    ) {
      const value: Omit<S["DecisionInput"], "reason"> & { reason?: string } = input(
        stage3 ? "TripStage3DecisionInput" : "DecisionInput",
        raw,
      );
      const explanation =
        stage3 && value.decision === "accept" && value.proposalId === null
          ? value.reason?.trim() || null
          : reason(value.reason as string);
      const { confirmOverLimits, returnForFixes, ...body } = value,
        confirmed = confirmOverLimits === true,
        returned = returnForFixes === true;
      // Over-limit confirmation applies only to a direct acceptance (owner decisions 5 and 6),
      // a return for fixes only to a direct rejection (VTC-169).
      if (confirmed && (value.decision !== "accept" || value.proposalId !== null))
        throw identityError(422);
      if (returned && (value.decision !== "reject" || value.proposalId !== null))
        throw identityError(422);
      // An absent or false flag keeps the pre-existing receipt fingerprint for identical retries.
      const normalized = stage3 ? { ...body, reason: explanation } : body;
      const fingerprint = {
        ...normalized,
        ...(confirmed && { confirmOverLimits: true }),
        ...(returned && { returnForFixes: true }),
      };
      return run(async (tx) => {
        const prepared = await prepareReviewerCommand(tx, id, actor);
        return once(
          tx,
          actor,
          "decide",
          key,
          { id, version, value: fingerprint, ...(stage3 && { view: "stage3" }) },
          async () => {
            expected(prepared.row, version);
            if (value.proposalId) {
              const [p] = await c(tx)
                .select()
                .from(tripProposals)
                .where(eq(tripProposals.id, value.proposalId))
                .for("share");
              if (!p) throw identityError(404);
              if (stage3 && value.factRevisionId !== (p.derivedFactId ?? p.baseFactId))
                throw identityError(409, "VERSION_CONFLICT");
              const reviewed = await reviewProposal(tx, prepared, actor, p, {
                decision: value.decision === "accept" ? "approve" : "reject",
                reviewedRevisionId: value.reviewedRevisionId,
                reason: explanation as string,
              });
              if (!("outcome" in reviewed.data)) throw identityError(409, "VERSION_CONFLICT");
              return { data: reviewed.data, version: reviewed.version };
            }
            const s = await support(tx, prepared.row, prepared.members),
              e = s.evidence.find((e) => e.factRevisionId === value.factRevisionId);
            const [reviewedSupport] = await c(tx)
              .select()
              .from(tripReviewWork)
              .where(eq(tripReviewWork.tripId, prepared.row.id))
              .for("share");
            if (!reviewedSupport?.supportHash.equals(s.hash))
              throw identityError(409, "VERSION_CONFLICT");
            const correction = await heldDamageCorrection(tx, prepared.row, prepared.members, s);
            const corrected = correction?.mode === "direct" ? correction.fact : null;
            const selected =
              corrected ??
              (stage3
                ? selectQuality(s.evidence, prepared.row.currentFactId, undefined, s.trailerTypes)
                    .selected
                : null);
            if (!e || ((corrected || stage3) && selected?.factRevisionId !== e.factRevisionId))
              throw identityError(409, "VERSION_CONFLICT");
            if (
              correction?.mode === "resolution" ||
              (value.decision === "accept" && correction?.mode === "blocked")
            )
              throw identityError(409, "RESOLUTION_REQUIRED");
            const manualRevision = prepared.manual.reports.find(
              (r) => r.revisionId === value.reviewedRevisionId,
            );
            if (
              prepared.manual.reports.length
                ? !manualRevision
                : value.reviewedRevisionId !== e.factRevisionId
            )
              throw identityError(409, "VERSION_CONFLICT");
            // A return needs something the author can correct; otherwise only a final rejection.
            if (returned) {
              const context = await correctionContext(
                tx,
                prepared.row,
                prepared.members,
                await groupSources(tx, prepared.members, prepared.manual.reports.length),
              );
              if (!context?.canReturn) throw identityError(409);
            }
            // Accepting a partially verified telemetry fact records the reviewer's confirmation
            // as a derived fact (VTC-173). The values come only from the locked source fact; any
            // gate left on the derived fact rejects the command and rolls the resolution back.
            const instant = at();
            const confirmedFacts =
              value.decision === "accept"
                ? await confirmable(tx, prepared, actor, e, correction, instant, true)
                : null;
            if (confirmedFacts) {
              const derived = await ports.trips.adjudication.derive(
                tx,
                prepared.row,
                e,
                newId(),
                actor.userId,
                {
                  ...confirmedFacts.changes,
                  reason: explanation ?? ACCEPTED_MEASURED_DISTANCE,
                  evidenceIds: [],
                },
                instant,
              );
              return commitDecision(
                tx,
                prepared,
                s,
                derived,
                "accepted",
                explanation,
                actor,
                value.reviewedRevisionId,
                confirmed,
                e.factRevisionId,
                [ACCEPTED_MEASURED_DISTANCE],
              );
            }
            return commitDecision(
              tx,
              prepared,
              corrected ? { ...s, correctedTelemetry: corrected } : s,
              e,
              value.decision === "accept" ? "accepted" : "rejected",
              explanation,
              actor,
              value.reviewedRevisionId,
              confirmed,
              undefined,
              returned ? [RETURNED_FOR_FIXES] : [],
            );
          },
        );
      });
    },
    /**
     * The trip author proposes values for unconfirmed facts (VTC-169). The proposal derives a
     * fact revision for a different reviewer; the previous result stays effective until then.
     */
    async propose(
      actor: Actor,
      id: string,
      key: string,
      version: number,
      raw: S["TripCorrectionInput"],
    ) {
      const value = input("TripCorrectionInput", raw);
      reason(value.reason);
      const { reason: _reason, evidenceIds, ...changes } = value;
      if (!Object.keys(changes).length) throw identityError(422);
      return run(async (tx) => {
        const prepared = await prepare(tx, id, actor, false),
          { row, members } = prepared;
        await ports.identity.authorizeInTransaction(tx, actor, "trips.submit_own");
        if (row.ownerId !== actor.userId) throw identityError(404);
        return once(
          tx,
          actor,
          "propose",
          key,
          { kind: "author_correction", id, version, value },
          async () => {
            expected(row, version);
            const context = await correctionContext(
              tx,
              row,
              members,
              await groupSources(tx, members, prepared.manual.reports.length),
              actor,
            );
            if (!context?.canPropose) throw identityError(409);
            if (Object.keys(changes).some((field) => !context.fields.includes(field as never)))
              throw identityError(422);
            const uploads = await ports.manual.correctionEvidenceInTransaction(
              tx,
              actor,
              row.id,
              evidenceIds,
              context.base.provider === "manual",
            );
            const result = await proposal(tx, prepared, actor, value, null);
            await ports.manual.correctionSubmittedInTransaction(
              tx,
              actor,
              row.id,
              result.id,
              result.version,
              uploads,
            );
            return { data: result, version: result.version };
          },
        );
      });
    },
    async proposalDecision(
      actor: Actor,
      id: string,
      proposalId: string,
      key: string,
      version: number,
      raw: S["ProposalDecisionInput"],
    ) {
      const value = input("ProposalDecisionInput", raw);
      reason(value.reason);
      if (value.tripDecision && value.decision !== "reject") throw identityError(422);
      return run(async (tx) => {
        const prepared = await prepareReviewerCommand(tx, id, actor);
        return once(tx, actor, "review", key, { id, proposalId, version, value }, async () => {
          expected(prepared.row, version);
          const [p] = await c(tx)
            .select()
            .from(tripProposals)
            .where(eq(tripProposals.id, applicationId(proposalId)))
            .for("share");
          if (!p) throw identityError(404);
          return reviewProposal(tx, prepared, actor, p, value);
        });
      });
    },
    async proposals(actor: Actor, id: string, options: Page = {}) {
      return run(async (tx) => {
        const { row, members } = await prepare(tx, id, actor, false),
          paging = page(actor, ["proposals", row.id], options),
          rows = await c(tx)
            .select()
            .from(tripProposals)
            .where(
              and(
                inArray(
                  tripProposals.tripId,
                  members.map((t) => t.id),
                ),
                paging.after?.time
                  ? or(
                      lt(tripProposals.createdAt, paging.after.time),
                      and(
                        eq(tripProposals.createdAt, paging.after.time),
                        lt(tripProposals.id, paging.after.id),
                      ),
                    )
                  : undefined,
              ),
            )
            .orderBy(desc(tripProposals.createdAt), desc(tripProposals.id))
            .limit(paging.limit + 1)
            .for("share");
        const result = paging.finish(rows, (r) => ({ id: r.id, time: r.createdAt }));
        return { ...result, items: await Promise.all(result.items.map((p) => proposalDto(tx, p))) };
      });
    },
    async getProposal(actor: Actor, id: string, proposalId: string) {
      return run(async (tx) => {
        const { row, members } = await prepare(tx, id, actor, false),
          [p] = await c(tx)
            .select()
            .from(tripProposals)
            .where(
              and(
                eq(tripProposals.id, applicationId(proposalId)),
                inArray(
                  tripProposals.tripId,
                  members.map((t) => t.id),
                ),
              ),
            )
            .for("share");
        if (!p) throw identityError(404);
        return { data: await proposalDto(tx, p), version: row.version };
      });
    },
    async associate(
      actor: Actor,
      id: string,
      key: string,
      version: number,
      raw: S["EventAssociationInput"],
    ) {
      const value = input("EventAssociationInput", raw);
      return run(async (tx) => {
        const prepared = await prepare(tx, id, actor, false),
          { row } = prepared;
        await ports.identity.authorizeInTransaction(tx, actor, "trips.submit_own");
        if (row.ownerId !== actor.userId) throw identityError(404);
        return once(tx, actor, "associate", key, { id, version, value }, async () => {
          expected(row, version);
          await ports.events.associateInTransaction(tx, actor, {
            eventId: value.eventId,
            memberId: row.ownerId,
            game: row.game,
          });
          if (row.decision === "accepted" || row.decision === "rejected") {
            const result = await proposal(tx, prepared, actor, null, value.eventId);
            return { data: result, version: result.version };
          }
          await c(tx)
            .insert(tripEventAssociations)
            .values({ tripId: row.id, eventId: value.eventId })
            .onDuplicateKeyUpdate({ set: { eventId: value.eventId } });
          const _changed = await ports.trips.adjudication.write(tx, row, {}, undefined);
          await assess(tx, row.id);
          const current = await ports.trips.groups.resolve(tx, row.id, true);
          return { data: { id: row.id, version: current.version }, version: current.version };
        });
      });
    },
  };
}
export type TripDecisions = ReturnType<typeof createTripDecisions>;
