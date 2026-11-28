import { createHash, createHmac, randomBytes } from "node:crypto";
import type { components } from "@vtc/contracts";
import {
  createUnitOfWork,
  newId,
  runMigrations,
  TransactionCommitOutcomeUnknownError,
  type TxContext,
  type UnitOfWork,
} from "@vtc/db";
import { applications } from "@vtc/db/admissions-schema";
import {
  catalogCargoes,
  catalogCompanies,
  catalogCompanyCities,
  catalogCompanyLogos,
} from "@vtc/db/catalogs-schema";
import {
  manualCorrectionHistory,
  manualCorrectionRequests,
  manualEvidence,
  manualReviewGates,
} from "@vtc/db/manual-reports-schema";
import { durableJobs } from "@vtc/db/platform-schema";
import { reconciliationCandidates, reconciliationSearches } from "@vtc/db/reconciliation-schema";
import { tripDecisions, tripEventAssociations, tripProposals } from "@vtc/db/trip-decisions-schema";
import { eq, inArray, tripContributions, tripFacts, trips } from "@vtc/db/trips-schema";
import type { Connection, RowDataPacket } from "mysql2/promise";
import { expect, test, afterAll as vAfter, beforeAll as vBefore } from "vitest";
import { createApp } from "../../apps/api/src/app.ts";
import type { AdmissionsConfig } from "../../apps/api/src/modules/admissions/security.ts";
import { createCatalogs } from "../../apps/api/src/modules/catalogs/service.ts";
import { createEvents, type Events } from "../../apps/api/src/modules/events/service.ts";
import { csrfProtection } from "../../apps/api/src/modules/identity/http.ts";
import {
  type Actor,
  createIdentity,
  type Identity,
} from "../../apps/api/src/modules/identity/service.ts";
import {
  createManualReports,
  type ManualReports,
} from "../../apps/api/src/modules/manual-reports/service.ts";
import {
  createQualificationInitialization,
  structuralLevels,
} from "../../apps/api/src/modules/qualifications/initialization.ts";
import {
  createQualifications,
  type Qualifications,
} from "../../apps/api/src/modules/qualifications/service.ts";
import {
  createReconciliation,
  type Reconciliation,
} from "../../apps/api/src/modules/reconciliation/service.ts";
import { canonicalJson } from "../../apps/api/src/modules/sources/contracts/canonical.ts";
import type { Telemetry } from "../../apps/api/src/modules/sources/contracts/telemetry.ts";
import {
  createTripDecisions,
  type TripDecisions,
} from "../../apps/api/src/modules/trip-decisions/service.ts";
import { createTripDecisionWorkspace } from "../../apps/api/src/modules/trip-decisions/workspace.ts";
import {
  createTrips,
  type ListOptions,
  type Trips,
} from "../../apps/api/src/modules/trips/service.ts";
import { createTripWorkspace } from "../../apps/api/src/modules/trips/workspace.ts";
import { createQueue, retryTransaction } from "../../apps/api/src/platform/jobs/queue.ts";
import { runPass } from "../../apps/api/src/platform/jobs/runner.ts";
import { identityAccessEvents } from "../../apps/api/src/platform/outbox/events.ts";
import { composeIdentity } from "../../apps/api/src/use-cases/identity-messaging.ts";
import { catalogConfig, seedCatalog } from "../fixtures/catalogs/synthetic.ts";
import {
  guardedSettings,
  reset,
  SCHEMA_SETUP_TIMEOUT_MS,
  testConnection,
} from "../persistence/support.ts";
import { telemetryFixture } from "../support/builders.ts";
import { schemaLifecycleHooks } from "../support/schema-lifecycle.ts";

const { beforeAll, afterAll } = schemaLifecycleHooks(vBefore, vAfter);
type S = components["schemas"];
let control: Connection,
  unit: UnitOfWork,
  identity: Identity,
  catalogs: ReturnType<typeof createCatalogs>,
  tripsService: Trips,
  manual: ManualReports,
  qualifications: Qualifications,
  events: Events,
  reconciliation: Reconciliation,
  service: TripDecisions;
let owner: Actor, dispatcher: Actor, deputy: Actor, director: Actor, directorCookie: string;
let instant = Date.parse("2026-10-10T12:00:00.000Z");
const now = () => new Date(instant),
  iso = () => now().toISOString(),
  key = () => randomBytes(32).toString("hex"),
  origin = "http://127.0.0.1:4173",
  password = "Fictional-decision-passphrase-42";
const ids = new Map<string, string>();
async function member(
  roles: ("driver" | "dispatcher" | "deputy_director")[] = ["driver"],
  name = "Fictional Decision Member",
) {
  const userId = newId(),
    email = `${userId}@example.invalid`,
    credential = await identity.prepareCredential(password);
  await unit.run(async (tx) => {
    await identity.insertWithCredential(tx, {
      userId,
      email,
      name,
      ...credential,
      roles,
    });
    await createQualificationInitialization(unit).initialize(tx, {
      userId,
      games: ["ets2", "ats"],
      assignedAt: "2026-10-10T12:00:00.000Z",
    });
  });
  const login = await identity.login(email, password),
    cookie = login.cookies.map((v) => v.split(";", 1)[0]).join("; ");
  return identity.authenticate(new Headers({ cookie }));
}
beforeAll(async () => {
  control = await testConnection();
  unit = createUnitOfWork(guardedSettings());
  await reset(control);
  await runMigrations(guardedSettings());
  identity = createIdentity(
    unit,
    { secret: key(), origin, production: false },
    { accessEvents: identityAccessEvents(unit) },
  );
  await identity.bootstrap({
    email: "decisions-director@example.invalid",
    name: "Fictional Decision Director",
    password,
  });
  const login = await identity.login("decisions-director@example.invalid", password);
  directorCookie = login.cookies.map((v) => v.split(";", 1)[0]).join("; ");
  director = await identity.authenticate(new Headers({ cookie: directorCookie }));
  owner = await member();
  dispatcher = await member(["dispatcher"]);
  deputy = await member(["deputy_director"]);
  catalogs = createCatalogs(unit, catalogConfig(), { identity }, now);
  const seeded = await seedCatalog(unit, "ets2", {
    cities: ["fixture_north", "fixture_south"],
    cargoes: [
      "fixture_crates",
      // Over-limit fixtures: a cargo with an allowed and one with a blocked ADR class.
      { code: "fixture_gas", adrClass: "2" },
      { code: "fixture_hazard", adrClass: "3" },
    ],
    trailers: ["fixture_box", "fixture_flatbed"],
  });
  for (const [code, id] of seeded.ids) ids.set(code, id);
  tripsService = createTrips(
    unit,
    { cursorKey: key() },
    {
      identity,
      catalogs,
      prepare: (tx, ownerId, game) => qualifications.prepareInTransaction(tx, [{ ownerId, game }]),
      sourceStored: async (tx, id) => {
        await service.assessInTransaction(tx, id);
      },
      manualEvidence: (tx, owner, payload, id) =>
        manual.validateSourceInTransaction(tx, owner, payload, id),
      manualProjection: (tx, ids) => manual.projectionInTransaction(tx, ids),
      manualRevisions: (tx, ids) => manual.revisionSummariesInTransaction(tx, ids),
      decisionProjection: (tx, id, actor) => service.privateProjectionInTransaction(tx, id, actor),
      eventTitles: (tx, ids, actor) => events.tripTitlesInTransaction(tx, ids, actor),
      eventAssociations: (tx, ids) => service.eventAssociationsInTransaction(tx, ids),
      fixAllowed: (tx, id) => service.fixAllowedInTransaction(tx, id),
    },
    now,
  );
  qualifications = createQualifications(unit, {}, { identity, trips: tripsService, catalogs }, now);
  manual = createManualReports(
    unit,
    { key: key(), maxFilesPerReport: 5, policyRevision: 1, orphanGraceMs: 60000 },
    { identity, catalogs, trips: tripsService },
    now,
  );
  events = createEvents(
    unit,
    { cursorKey: key() },
    {
      identity,
      catalogs,
      tripChanged: (tx, id, generation) => service.eventChangedInTransaction(tx, id, generation),
      attendanceTripIds: (tx, actor, eventId, game, memberIds) =>
        service.eventAttendanceTripIdsInTransaction(tx, actor, eventId, game, memberIds),
    },
    now,
  );
  reconciliation = createReconciliation(
    unit,
    { key: key() },
    {
      identity,
      trips: tripsService,
      qualifications,
      manual,
      workflowChanged: (tx, id) => service.assessInTransaction(tx, id),
    },
    now,
  );
  service = createTripDecisions(
    unit,
    { key: key() },
    { identity, trips: tripsService, qualifications, manual, events },
    now,
  );
  // A mass limit to break, and conditions far enough away that nobody is promoted by accident.
  await configureFirstLevel({ massMaxKg: "20000" });
  instant = Date.parse("2026-10-21T12:00:00.000Z");
}, SCHEMA_SETUP_TIMEOUT_MS);
afterAll(async () => {
  await unit?.close();
  await control?.end();
}, SCHEMA_SETUP_TIMEOUT_MS);
const openLimits: S["QualificationLimitsInput"] = {
  massMinKg: null,
  massMaxKg: null,
  distanceMinM: null,
  distanceMaxM: null,
  cargoDamageMaxPercent: null,
  trailers: { mode: "any", typeIds: [] },
  adr: { mode: "any", classes: [] },
  hardModeRequired: false,
};
async function configureFirstLevel(limits: Partial<S["QualificationLimitsInput"]>) {
  const level = await qualifications.detail(director, structuralLevels.ets2[0]);
  return qualifications.update(director, level.id, {
    expectedVersion: level.version,
    name: level.name,
    limits: { ...openLimits, ...limits },
    conditions: { requiredTrips: 1000, requiredDistanceM: "100" },
  });
}
function payload(kind: "completed" | "started" | "closed-partial" = "completed") {
  const p = telemetryFixture(kind) as unknown as Telemetry;
  p.eventId = newId();
  p.source.tripId = newId();
  p.source.pluginSessionId = newId();
  p.snapshot.context.gameBuild = { available: true, value: "synthetic-build" };
  if (p.snapshot.start.utcMs !== null) p.snapshot.start.utcMs = instant - 60000;
  if (p.snapshot.end?.utcMs !== null && p.snapshot.end) p.snapshot.end.utcMs = instant;
  p.createdUtcMs = instant;
  return p;
}
const receive = (
  p = payload(),
  who = owner,
  target?: { tripId: string; expectedVersion: number },
) =>
  retryTransaction(unit, (tx) =>
    tripsService.storeInTransaction(tx, "ets2telemetry", p, {
      ownerUserId: who.userId,
      connection: { state: "unknown", referenceId: null },
      ...(target ? { canonical: target } : {}),
    }),
  );
async function state(id: string) {
  return unit.run(
    async (tx) => (await unit.client(tx).select().from(trips).where(eq(trips.id, id)))[0],
  );
}
async function credit(id: string) {
  return unit.run(
    async (tx) =>
      (
        await unit
          .client(tx)
          .select()
          .from(tripContributions)
          .where(eq(tripContributions.tripId, id))
      )[0],
  );
}
const manualReferenceDates = {
  startedAt: "2026-09-19T08:00:00.000Z",
  completedAt: "2026-09-19T09:00:00.000Z",
};
async function report(
  who = owner,
  target = manual,
  load: {
    cargoMassKg?: string;
    cargo?: string | S["ManualCatalogSelection"];
    trailerType?: string;
    origin?: S["ManualCatalogSelection"];
    eventId?: string;
    originCompanyId?: string;
    destinationCompanyId?: string;
    cargoDamagePercent?: number;
  } = {},
) {
  const id = newId();
  await unit.run((tx) =>
    unit
      .client(tx)
      .insert(manualEvidence)
      .values({
        id,
        ownerId: who.userId,
        state: "ready",
        generation: newId(),
        originalName: "fictional.png",
        contentType: "image/png",
        byteLength: 1,
        sha256: randomBytes(32),
        fingerprint: randomBytes(32),
        createdAt: iso(),
        updatedAt: iso(),
        nextCheckAt: iso(),
      }),
  );
  const pin = (name: string) => ({
    status: "resolved" as const,
    entityId: ids.get(name) as string,
  });
  return target.submitReport(who, newId(), {
    fields: {
      game: "ets2",
      origin: load.origin ?? pin("fixture_north"),
      destination: pin("fixture_south"),
      cargo: typeof load.cargo === "object" ? load.cargo : pin(load.cargo ?? "fixture_crates"),
      trailerType: pin(load.trailerType ?? "fixture_box"),
      cargoMassKg: load.cargoMassKg ?? "18000",
      actualDistanceM: "123400",
      evidenceIds: [id],
      ...manualReferenceDates,
      ...(load.eventId ? { eventId: load.eventId } : {}),
      ...(load.originCompanyId ? { originCompanyId: load.originCompanyId } : {}),
      ...(load.destinationCompanyId ? { destinationCompanyId: load.destinationCompanyId } : {}),
      ...(load.cargoDamagePercent === undefined
        ? {}
        : { cargoDamagePercent: load.cargoDamagePercent }),
    },
  });
}
/** A direct decision; "return" is a rejection the driver may fix (VTC-169). */
async function decide(
  id: string,
  decision: "accept" | "reject" | "return" = "accept",
  actor = dispatcher,
  commandKey = newId(),
) {
  const review = await service.review(actor, id);
  return service.decide(actor, id, commandKey, review.version, {
    decision: decision === "accept" ? "accept" : "reject",
    reviewedRevisionId: review.data.trip.manualRevision?.id ?? review.data.factRevisionId,
    factRevisionId: review.data.factRevisionId,
    proposalId: null,
    reason: "Fictional evidence review",
    ...(decision === "return" ? { returnForFixes: true } : {}),
  });
}
async function overLimitDecide(
  id: string,
  confirmOverLimits: boolean | undefined,
  actor = dispatcher,
  commandKey = newId(),
  decision: "accept" | "reject" = "accept",
) {
  const review = await service.review(actor, id);
  return service.decide(actor, id, commandKey, review.version, {
    decision,
    reviewedRevisionId: review.data.trip.manualRevision?.id ?? review.data.factRevisionId,
    factRevisionId: review.data.factRevisionId,
    proposalId: null,
    reason: "Fictional over-limit review",
    ...(confirmOverLimits === undefined ? {} : { confirmOverLimits }),
  });
}
async function audits(tripId: string) {
  const [rows] = await control.execute<RowDataPacket[]>(
    "SELECT operation, CAST(actor_id AS CHAR) actor, reason FROM audit_entries WHERE subject_id=? AND operation IN ('report.reviewed','report.accepted_over_limits') ORDER BY occurred_at, operation",
    [tripId],
  );
  return rows.map((r) => ({ operation: r.operation, actor: r.actor, reason: r.reason }));
}
async function decideProposal(...args: Parameters<TripDecisions["proposalDecision"]>) {
  const result = await service.proposalDecision(...args);
  if (!("outcome" in result.data)) throw new Error("SYNTHETIC_TERMINAL_DECISION_EXPECTED");
  return { data: result.data, version: result.version };
}
/** A complete v1.1 telemetry trip held only because its whole-trip distance is unsupported. */
function heldPayload() {
  const p = payload();
  p.contract.minor = 1;
  p.snapshot.hardModeResult = "qualified";
  p.snapshot.evidence.ruleContextComplete = false;
  p.snapshot.evidence.reasons = ["accounting-unavailable"];
  return p;
}
/** The trip author's own correction (VTC-169) on the current trip version. */
async function correct(
  id: string,
  changes: Partial<S["TripCorrectionInput"]>,
  who = owner,
  evidenceIds: string[] = [],
  reason = "Fictional driver correction",
) {
  const row = await state(id);
  return service.propose(who, id, newId(), row?.version as number, {
    reason,
    evidenceIds,
    ...changes,
  });
}
async function approve(id: string, proposalId: string, reviewer = deputy) {
  const p = await service.getProposal(reviewer, id, proposalId);
  return {
    p,
    result: await decideProposal(reviewer, id, p.data.id, newId(), p.version, {
      decision: "approve",
      reviewedRevisionId: p.data.revisionId,
      reason: "Fictional verified correction",
    }),
  };
}
/** The author corrects the distance and a different reviewer approves it. */
async function resolveDistance(
  id: string,
  distance: string,
  extra: Partial<S["TripCorrectionInput"]> = {},
) {
  const proposed = await correct(
    id,
    { actualDistanceM: distance, ...extra },
    owner,
    extra.evidenceIds,
  );
  return approve(id, proposed.data.id);
}
/** An immutable screenshot row of a member, ready unless stated. */
async function screenshot(
  who = owner,
  evidenceState: "ready" | "processing" | "deleting" = "ready",
) {
  const id = newId();
  await unit.run((tx) =>
    unit
      .client(tx)
      .insert(manualEvidence)
      .values({
        id,
        ownerId: who.userId,
        state: evidenceState,
        generation: newId(),
        originalName: "fictional-correction.png",
        contentType: "image/png",
        byteLength: 1,
        sha256: randomBytes(32),
        fingerprint: randomBytes(32),
        createdAt: iso(),
        updatedAt: iso(),
        nextCheckAt: iso(),
      }),
  );
  return id;
}
/**
 * A text-only author request as released before VTC-169 wrote it: the pending request, its
 * history, the review gate and hold, and the origin proposal without values.
 */
async function legacyRequest(tripId: string, reason: string) {
  const row = (await state(tripId))!,
    requestId = newId(),
    proposalId = newId(),
    revisionId = newId(),
    at = iso();
  await unit.run(async (tx) => {
    const db = unit.client(tx);
    await db.insert(manualCorrectionRequests).values({
      id: requestId,
      ownerId: row.ownerId,
      tripId,
      baseTripVersion: row.version,
      baseRevisionId: null,
      reason,
      status: "pending",
      requestedAt: at,
    });
    // One millisecond earlier, so a decline at the same test instant sorts after it.
    await db.insert(manualCorrectionHistory).values({
      id: newId(),
      requestId,
      status: "pending",
      recordedAt: new Date(instant - 1).toISOString(),
    });
    await db
      .insert(manualReviewGates)
      .values({ tripId, underReview: true })
      .onDuplicateKeyUpdate({ set: { underReview: true } });
    await db
      .update(trips)
      .set({ reviewHold: true, correctionPending: true })
      .where(eq(trips.id, tripId));
    await db.insert(tripProposals).values({
      id: proposalId,
      revisionId,
      tripId,
      kind: "correction_request",
      correctionRequestId: requestId,
      authorId: row.ownerId,
      baseTripVersion: row.version,
      baseFactId: row.currentFactId as string,
      supportHash: randomBytes(32),
      reason,
      evidenceIds: [],
      createdAt: at,
    });
  });
  return { requestId, proposalId, revisionId };
}
async function privateTrip(who: Actor, id: string) {
  const view = await tripsService.detail(who, id);
  if (view.view !== "private") throw Error("EXPECTED_PRIVATE_TRIP");
  return view;
}
const refusedFor = (codes: number[]) => (error: { statusCode?: number }) =>
  codes.includes(error.statusCode ?? 0);

test("a coherent terminal revision supplies damage even when the opening observed a different value", async () => {
  await configureFirstLevel({ massMaxKg: "20000", cargoDamageMaxPercent: "2.5" });
  try {
    for (const [damage, verdict] of [
      [{ available: true, value: 0.025, unit: "fraction" }, "accepted"],
      [{ available: true, value: 0.02500000000000001, unit: "fraction" }, "rejected"],
      [{ available: false, reason: "not-observed", unit: "fraction" }, "pending_review"],
    ] as const) {
      const opened = payload("started");
      const openingDamage = { available: true, value: 0.4, unit: "fraction" } as const;
      opened.snapshot.cargoDamage = openingDamage;
      const initial = await receive(opened);
      const delivery = payload();
      delivery.source = structuredClone(opened.source);
      delivery.snapshot.start = structuredClone(opened.snapshot.start);
      delivery.revision = 2;
      delivery.snapshot.cargoDamage = { ...damage };
      const completed = await receive(delivery);
      expect(completed.tripId).toBe(initial.tripId);
      expect(await state(initial.tripId)).toMatchObject({
        currentFactId: await factOf(completed),
        outcome: "delivered",
        decision: verdict,
      });
      const view = await tripsService.detail(owner, initial.tripId);
      expect(view).toMatchObject({
        qualificationCheck: {
          rules: expect.arrayContaining([
            {
              rule: "cargo_damage",
              maxPercent: "2.5",
              observedPercent: damage.available
                ? verdict === "accepted"
                  ? "2.5"
                  : "2.500000000000001"
                : null,
              result: damage.available ? (verdict === "accepted" ? "pass" : "fail") : "unknown",
            },
          ]),
        },
      });
      const before = await state(initial.tripId);
      expect((await receive(delivery)).duplicate).toBe(true);
      expect(await state(initial.tripId)).toEqual(before);
      if (verdict === "accepted") {
        const contribution = await credit(initial.tripId);
        const correction = structuredClone(delivery);
        correction.eventId = newId();
        correction.revision = 3;
        correction.type = "trip.corrected";
        correction.snapshot.cargoDamage = { ...openingDamage };
        await receive(correction);
        expect(await state(initial.tripId)).toMatchObject({
          currentFactId: await factOf(completed),
          decision: "accepted",
          correctionPending: true,
        });
        expect(await credit(initial.tripId)).toEqual(contribution);
        expect(await tripsService.detail(owner, initial.tripId)).toMatchObject({
          qualificationCheck: {
            basis: "decision",
            rules: expect.arrayContaining([
              { rule: "cargo_damage", maxPercent: "2.5", observedPercent: "2.5", result: "pass" },
            ]),
          },
        });
      }
    }
    await configureFirstLevel({ massMaxKg: "20000", cargoDamageMaxPercent: "0" });
    const tiny = payload();
    const tinyDamage = { available: true, value: 1e-20, unit: "fraction" } as const;
    tiny.snapshot.cargoDamage = tinyDamage;
    const receipt = await receive(tiny);
    expect(await state(receipt.tripId)).toMatchObject({ decision: "rejected" });
    expect(await tripsService.detail(owner, receipt.tripId)).toMatchObject({
      qualificationCheck: {
        basis: "decision",
        rules: expect.arrayContaining([
          {
            rule: "cargo_damage",
            maxPercent: "0",
            observedPercent: "0.000000000000000001",
            result: "fail",
          },
        ]),
      },
    });
  } finally {
    await configureFirstLevel({ massMaxKg: "20000" });
  }
});

test("immutable manual damage drives review, over-limit confirmation and retained snapshots", async () => {
  // These pending revisions predate the level configuration.
  const zero = await report(owner, manual, { cargoDamagePercent: 0 });
  const tiny = await report(owner, manual, { cargoDamagePercent: 1e-20 });
  const missing = await report(owner, manual, { cargoMassKg: "21000" });
  await configureFirstLevel({ massMaxKg: "20000", cargoDamageMaxPercent: "0" });
  try {
    expect((await decide(zero.tripId)).data.outcome).toBe("accepted");
    const review = await service.review(dispatcher, tiny.tripId);
    expect(review.data.acceptance.mode).toBe("over_limits");
    const failure = {
      rule: "cargo_damage",
      maxPercent: "0",
      observedPercent: "0.00000000000000000001",
      result: "fail",
    };
    expect(review.data.qualificationCheck.rules).toContainEqual(failure);
    await expect(overLimitDecide(tiny.tripId, false)).rejects.toMatchObject({ statusCode: 409 });
    const accepted = await overLimitDecide(tiny.tripId, true);
    expect(accepted.data).toMatchObject({
      outcome: "accepted",
      acceptedOverLimits: true,
      reasonCodes: ["qualification_cargo_damage", "accepted_over_limits"],
    });
    const unknown = await service.review(dispatcher, missing.tripId);
    expect(unknown.data.acceptance).toMatchObject({
      mode: "unavailable",
      blockedReasonCodes: ["qualification_unknown"],
    });
    expect(unknown.data.qualificationCheck.rules).toContainEqual({
      rule: "cargo_damage",
      maxPercent: "0",
      observedPercent: null,
      result: "unknown",
    });
    await expect(overLimitDecide(missing.tripId, true)).rejects.toMatchObject({ statusCode: 409 });

    await configureFirstLevel({ massMaxKg: "20000", cargoDamageMaxPercent: "100" });
    expect(await tripsService.detail(owner, tiny.tripId)).toMatchObject({
      qualificationCheck: { basis: "decision", rules: expect.arrayContaining([failure]) },
    });
  } finally {
    await configureFirstLevel({ massMaxKg: "20000" });
  }
});

test("sufficient HaulMP telemetry accepts once regardless of its recorded audit; exact replay has no second effect", async () => {
  const p = payload();
  p.contract.minor = 1;
  p.snapshot.hardModeResult = "not-qualified";
  p.snapshot.gameMode = {
    mode: "haulmp",
    method: "module-scan",
    confidence: "strong",
    ambiguous: false,
  };
  p.snapshot.job.market = { available: true, value: "cargo_market" };
  const r = await receive(p),
    before = await state(r.tripId),
    saved = await credit(r.tripId);
  expect(before?.decision).toBe("accepted");
  expect(saved?.credited).toBe(true);
  const review = await service.review(dispatcher, r.tripId);
  expect(review.data.trip.effectiveFacts?.recordedTelemetry).toEqual({
    jobType: "cargo-market",
    gameMode: "haulmp",
    hardModeResult: "not-qualified",
  });
  const replay = await receive(p);
  expect(replay.duplicate).toBe(true);
  expect(await state(r.tripId)).toEqual(before);
  expect(await credit(r.tripId)).toEqual(saved);
  const [events] = await control.execute<RowDataPacket[]>(
    "SELECT COUNT(*) n FROM outbox_events WHERE type='trip.decision_changed' AND aggregate_id=?",
    [r.tripId],
  );
  expect(Number(events[0]?.n)).toBe(1);
});
test("open stays unassessed; a missing game build no longer gates resolution; missing history/recording/completion/distance routes review; known violation rejects", async () => {
  const open = await receive(payload("started"));
  expect((await state(open.tripId))?.decision).toBe("unassessed");
  const unbuilt = payload();
  unbuilt.snapshot.context.gameBuild = { available: false, reason: "not-observed" };
  unbuilt.snapshot.context.mapId = { available: false, reason: "not-observed" };
  expect((await state((await receive(unbuilt)).tripId))?.decision).toBe("accepted");
  const missing = payload();
  missing.snapshot.trailers.complete = false;
  missing.contract.minor = 1;
  missing.snapshot.hardModeResult = "qualified";
  missing.snapshot.gameMode = {
    mode: "haulmp",
    method: "process-scan",
    confidence: "weak",
    ambiguous: false,
  };
  const r = await receive(missing);
  expect((await state(r.tripId))?.decision).toBe("pending_review");
  expect(await credit(r.tripId)).toBeUndefined();
  const fail = payload();
  if (fail.snapshot.job.cargoMass.available) fail.snapshot.job.cargoMass.value = 21000;
  expect((await state((await receive(fail)).tripId))?.decision).toBe("rejected");
});
test("actual closed-none source retains uncertain terminal state for review without a fabricated rejection or contribution", async () => {
  const r = await receive(payload("closed-partial")),
    row = await state(r.tripId);
  expect(row?.outcome).toBe("none");
  expect(row?.recording).toBe("partial");
  expect(row?.decision).toBe("pending_review");
  expect(row?.reviewReasons).toContain("terminal_outcome_unknown");
  expect(await credit(r.tripId)).toBeUndefined();
  const [decisions] = await control.execute<RowDataPacket[]>(
    "SELECT COUNT(*) n FROM trip_decisions WHERE trip_id=?",
    [r.tripId],
  );
  expect(Number(decisions[0]?.n)).toBe(0);
});

test("frozen ingestion preserves reversed checkpoint and anomalous clock timestamps as unsupported review evidence", async () => {
  for (const basis of ["checkpoint", "clock-anomaly"] as const) {
    const p = payload();
    p.snapshot.start.utcMs = instant;
    p.snapshot.end!.utcMs = instant - 60000;
    if (basis === "checkpoint") {
      p.snapshot.start.basis = "checkpoint";
      p.snapshot.start.eventSeq = null;
      p.snapshot.end!.basis = "last-known";
      p.snapshot.end!.eventSeq = null;
      p.snapshot.openedBy = "checkpoint";
      p.snapshot.openedEventSeq = null;
      p.snapshot.checkpointNextEventSeq = "100";
    } else p.snapshot.evidence.clockAnomaly = true;
    const r = await receive(p),
      row = await state(r.tripId);
    expect(row?.decision).toBe("pending_review");
    expect(row?.reviewReasons).not.toContain("actual_time_order_invalid");
    expect(await credit(r.tripId)).toBeUndefined();
    const f = await unit.run(
      async (tx) =>
        (await tripsService.adjudication.facts(tx, [row?.currentFactId as string], true)).get(
          row?.currentFactId as string,
        )?.evidence,
    );
    expect(f?.start.verifiedActual).toBe(false);
    expect(f?.end.verifiedActual).toBe(false);
    expect(f?.start.utc).toBe(iso());
    expect(f?.end.utc).toBe(new Date(instant - 60000).toISOString());
    const [decisions] = await control.execute<RowDataPacket[]>(
      "SELECT COUNT(*) n FROM trip_decisions WHERE trip_id=?",
      [r.tripId],
    );
    expect(Number(decisions[0]?.n)).toBe(0);
  }
});

test("manual waits for a different authorized human; self review denied even Director; acceptance uses confirmation", async () => {
  const r = await report(),
    before = await state(r.tripId);
  expect(before?.decision).toBe("pending_review");
  await expect(decide(r.tripId, "accept", owner)).rejects.toMatchObject({ statusCode: 403 });
  const result = await decide(r.tripId);
  expect(result.data.outcome).toBe("accepted");
  expect(result.data.basis.attributionBasis).toBe("manual_confirmation");
  expect(result.data.basis.reportingAt).toBe(iso());
  expect((await credit(r.tripId))?.credited).toBe(true);
  expect((await state(r.tripId))?.actualStart).toBeNull();
  const own = await report(director);
  await expect(decide(own.tripId, "accept", director)).rejects.toMatchObject({
    statusCode: 403,
    publicCode: "SELF_REVIEW_FORBIDDEN",
  });
});
test("two dispatchers decide at most once and permanent receipts reject conflicting input and stale ETags", async () => {
  const r = await report(),
    review = await service.review(dispatcher, r.tripId),
    value = {
      decision: "accept" as const,
      reviewedRevisionId: r.currentRevision.id,
      factRevisionId: review.data.factRevisionId,
      proposalId: null,
      reason: "Fictional concurrent review",
    },
    commandKey = newId();
  const results = await Promise.allSettled([
    service.decide(dispatcher, r.tripId, commandKey, review.version, value),
    service.decide(deputy, r.tripId, newId(), review.version, value),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const win = results[0];
  if (win?.status === "fulfilled") {
    expect(await service.decide(dispatcher, r.tripId, commandKey, review.version, value)).toEqual(
      win.value,
    );
    await expect(
      service.decide(dispatcher, r.tripId, commandKey, review.version, {
        ...value,
        reason: "Different",
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
  }
  await expect(
    service.decide(deputy, r.tripId, newId(), review.version, value),
  ).rejects.toMatchObject({ statusCode: 409 });
});
test("an approved driver correction changes real FK-backed credit and reconstructs after raw expiry", async () => {
  const p = heldPayload();
  p.snapshot.gameMode = {
    mode: "single-player",
    method: "process-scan",
    confidence: "weak",
    ambiguous: false,
  };
  p.snapshot.job.market = { available: true, value: "quick_job" };
  const r = await receive(p),
    original = await state(r.tripId);
  expect(original?.decision).toBe("pending_review");
  expect(await credit(r.tripId)).toBeUndefined();
  // Legacy rows have their mode provenance but no normalized market. Derived rows inherit that shape.
  await control.execute(
    "UPDATE trip_facts SET evidence=JSON_REMOVE(evidence,'$.recordedTelemetry') WHERE message_id=?",
    [r.sourceRecordId],
  );
  const b = await resolveDistance(r.tripId, "300000");
  expect(b.result.data.outcome).toBe("accepted");
  expect(b.result.data.basis.factRevisionId).not.toBe(original?.currentFactId);
  expect((await credit(r.tripId))?.actualDistanceM).toBe("300000.000000000000000000");
  expect((await credit(r.tripId))?.factId).toBe(b.result.data.basis.factRevisionId);
  const legacy = (jobType: string) => ({
    factRevisionId: b.result.data.basis.factRevisionId,
    recordedTelemetry: { jobType, gameMode: "single-player", hardModeResult: "unknown" },
  });
  expect((await service.review(dispatcher, r.tripId)).data.trip.effectiveFacts).toMatchObject(
    legacy("quick-job"),
  );
  await unit.run(async (tx) => {
    await tripsService.retentionPolicyInTransaction(tx, r.sourceRecordId, {
      reviewedPolicyReference: "synthetic/trip-decisions/v1",
      eligibleAt: iso(),
      hold: false,
    });
    expect(await tripsService.expirePayloadInTransaction(tx, r.sourceRecordId)).toBe(true);
    const f = (
      await tripsService.adjudication.facts(tx, [b.result.data.basis.factRevisionId], true)
    ).get(b.result.data.basis.factRevisionId);
    expect(f?.evidence.actualDistanceM).toMatchObject({ status: "known", value: "300000" });
    expect(f?.evidence.sourceRecordId).toBe(r.sourceRecordId);
  });
  expect((await receive(p)).duplicate).toBe(true);
  expect((await service.review(dispatcher, r.tripId)).data.trip.effectiveFacts).toMatchObject(
    legacy("unknown"),
  );
  const other = await receive(),
    left = await state(r.tripId),
    right = await state(other.tripId),
    merged = await reconciliation.merge(director, newId(), {
      primaryTripId: r.tripId,
      secondaryTripId: other.tripId,
      primaryVersion: left?.version as number,
      secondaryVersion: right?.version as number,
      reason: "Fictional derived lineage merge",
    }),
    current = await reconciliation.get(director, merged.data.id);
  const alias = await tripsService.detail(owner, other.tripId);
  expect(alias).toMatchObject({
    view: "private",
    summary: { id: r.tripId },
    effectiveFacts: legacy("unknown"),
  });
  await reconciliation.reverse(director, merged.data.id, newId(), current.version, {
    primaryVersion: current.data.primaryVersion,
    secondaryVersion: current.data.secondaryVersion,
    reason: "Fictional supported independent restoration",
  });
  expect((await credit(r.tripId))?.factId).toBe(b.result.data.basis.factRevisionId);
  expect((await credit(r.tripId))?.actualDistanceM).toBe("300000.000000000000000000");
  await control.execute("UPDATE trip_facts SET actual_distance_m='999999' WHERE id=?", [
    b.result.data.basis.factRevisionId,
  ]);
  try {
    await expect(
      unit.run((tx) =>
        tripsService.adjudication.facts(tx, [b.result.data.basis.factRevisionId], true),
      ),
    ).rejects.toThrow("DERIVED_PROVENANCE_VALUE_MISMATCH");
  } finally {
    await control.execute("UPDATE trip_facts SET actual_distance_m='300000' WHERE id=?", [
      b.result.data.basis.factRevisionId,
    ]);
  }
});

test("driver corrections reject foreign evidence, invalid catalog kinds and locked facts without effects", async () => {
  const p = heldPayload();
  p.snapshot.job.cargoId = { available: true, value: "fixture_unlisted_cargo" };
  const a = await receive(p),
    other = await report(await member()),
    before = await credit(a.tripId),
    row = await state(a.tripId);
  expect(row?.decision).toBe("pending_review");
  await expect(
    correct(
      a.tripId,
      { actualDistanceM: "250000" },
      owner,
      other.currentRevision.fields.evidenceIds,
    ),
  ).rejects.toMatchObject({ statusCode: 404 });
  await expect(
    correct(a.tripId, { cargoId: ids.get("fixture_north") as string }),
  ).rejects.toMatchObject({ statusCode: 422 });
  // A confirmed fact is locked.
  await expect(
    correct(a.tripId, { originCityId: ids.get("fixture_south") as string }),
  ).rejects.toMatchObject({ statusCode: 422 });
  expect(await credit(a.tripId)).toEqual(before);
  expect(await state(a.tripId)).toEqual(row);
});

test("a return lets the driver correct again, stale support blocks approval and a final rejection refuses", async () => {
  const p = heldPayload(),
    r = await receive(p),
    first = await correct(r.tripId, { actualDistanceM: "200000" }),
    detail = await service.getProposal(dispatcher, r.tripId, first.data.id);
  expect(detail.data).toMatchObject({
    kind: "resolution",
    authorId: owner.userId,
    state: "pending",
  });
  expect(await credit(r.tripId)).toBeUndefined();
  await expect(
    service.proposalDecision(deputy, r.tripId, detail.data.id, newId(), detail.version, {
      decision: "approve",
      reviewedRevisionId: detail.data.revisionId,
      reason: "Fictional decision on an approval",
      tripDecision: "rejected",
    }),
  ).rejects.toMatchObject({ statusCode: 422 });
  const returned = await decideProposal(deputy, r.tripId, detail.data.id, newId(), detail.version, {
    decision: "reject",
    reviewedRevisionId: detail.data.revisionId,
    reason: "Fictional distance still unproven",
    tripDecision: "returned_for_fixes",
  });
  expect(returned.data.outcome).toBe("rejected");
  expect(returned.data.reasonCodes).toContain("returned_for_fixes");
  expect(
    (await service.getProposal(dispatcher, r.tripId, detail.data.id)).data.review?.decision,
  ).toBe("reject");
  expect((await credit(r.tripId))?.credited ?? false).toBe(false);
  const view = await privateTrip(owner, r.tripId);
  expect(view.correction).toMatchObject({
    canPropose: true,
    fields: [
      expect.objectContaining({
        field: "actualDistanceM",
        reported: "123400",
        reasonCode: "whole_trip_distance_unknown",
      }),
    ],
  });
  const pending = await correct(r.tripId, { actualDistanceM: "400000" });
  await expect(correct(r.tripId, { actualDistanceM: "410000" })).rejects.toMatchObject({
    statusCode: 409,
  });
  const revision = { ...structuredClone(p), eventId: newId(), revision: p.revision + 1 };
  await receive(revision);
  const current = await service.getProposal(dispatcher, r.tripId, pending.data.id);
  expect(current.version).toBe((await state(r.tripId))?.version);
  await expect(
    decideProposal(deputy, r.tripId, current.data.id, newId(), current.version, {
      decision: "approve",
      reviewedRevisionId: current.data.revisionId,
      reason: "Fictional obsolete review",
    }),
  ).rejects.toMatchObject({ statusCode: 409 });
  // A final rejection leaves the driver nothing to correct.
  await service.proposalDecision(deputy, r.tripId, current.data.id, newId(), current.version, {
    decision: "reject",
    reviewedRevisionId: current.data.revisionId,
    reason: "Fictional final rejection",
    tripDecision: "rejected",
  });
  expect((await state(r.tripId))?.decision).toBe("rejected");
  expect((await privateTrip(owner, r.tripId)).correction?.canPropose ?? false).toBe(false);
  await expect(correct(r.tripId, { actualDistanceM: "420000" })).rejects.toMatchObject({
    statusCode: 409,
  });
});

/** Rows a correction or its review may write for a trip, to prove a rollback left none. */
async function correctionRows(tripId: string) {
  const [rows] = await control.execute<RowDataPacket[]>(
    "SELECT (SELECT COUNT(*) FROM trip_proposals WHERE trip_id=?) proposals, (SELECT COUNT(*) FROM trip_proposal_reviews r JOIN trip_proposals p ON p.id=r.proposal_id WHERE p.trip_id=?) reviews, (SELECT COUNT(*) FROM trip_resolutions WHERE trip_id=?) resolutions, (SELECT COUNT(*) FROM manual_correction_submissions WHERE trip_id=?) submissions, (SELECT COUNT(*) FROM trip_decisions WHERE trip_id=?) decisions, (SELECT COUNT(*) FROM trip_facts WHERE canonical_trip_id=?) facts",
    [tripId, tripId, tripId, tripId, tripId, tripId],
  );
  return Object.fromEntries(
    Object.entries(rows[0] ?? {}).map(([key, value]) => [key, Number(value)]),
  );
}

test("an author correction racing a reviewer decision, or another correction, commits at most once", async () => {
  // The driver's correction and a final rejection race on the same trip version.
  const raced = await receive(heldPayload()),
    review = await service.review(dispatcher, raced.tripId);
  const results = await Promise.allSettled([
    correct(raced.tripId, { actualDistanceM: "200000" }),
    service.decide(dispatcher, raced.tripId, newId(), review.version, {
      decision: "reject",
      reviewedRevisionId: review.data.factRevisionId,
      factRevisionId: review.data.factRevisionId,
      proposalId: null,
      reason: "Fictional concurrent final rejection",
    }),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  for (const result of results)
    if (result.status === "rejected") expect(result.reason).toMatchObject({ statusCode: 409 });
  const rows = await correctionRows(raced.tripId);
  if (results[0]?.status === "fulfilled") {
    expect(rows).toMatchObject({ proposals: 1, submissions: 1, decisions: 0 });
    expect((await state(raced.tripId))?.decision).toBe("pending_review");
  } else {
    expect(rows).toMatchObject({ proposals: 0, submissions: 0, decisions: 1 });
    expect((await state(raced.tripId))?.decision).toBe("rejected");
  }

  // Two corrections on one version: one wins, the other is a 409 conflict.
  const twice = await receive(heldPayload()),
    version = (await state(twice.tripId))?.version as number;
  const send = (distance: string) =>
    service.propose(owner, twice.tripId, newId(), version, {
      reason: "Fictional concurrent driver correction",
      evidenceIds: [],
      actualDistanceM: distance,
    });
  const pair = await Promise.allSettled([send("200000"), send("210000")]);
  expect(pair.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(pair.find((result) => result.status === "rejected")).toMatchObject({
    reason: { statusCode: 409 },
  });
  expect(await correctionRows(twice.tripId)).toMatchObject({ proposals: 1, submissions: 1 });
});

test("a failing correction step or trip decision inside a proposal review rolls back every row", async () => {
  const faulty = (overrides: {
    manual?: Partial<ManualReports>;
    qualifications?: Partial<typeof qualifications>;
  }) =>
    createTripDecisions(
      unit,
      service.config,
      {
        identity,
        trips: tripsService,
        qualifications: { ...qualifications, ...overrides.qualifications },
        manual: { ...manual, ...overrides.manual },
        events,
      },
      now,
    );
  // The submission record fails after the proposal, resolution and derived fact were written.
  const r = await receive(heldPayload()),
    before = { rows: await correctionRows(r.tripId), state: await state(r.tripId) };
  await expect(
    faulty({
      manual: {
        correctionSubmittedInTransaction: async () => {
          throw new Error("SYNTHETIC_SUBMISSION_FAILURE");
        },
      },
    }).propose(owner, r.tripId, newId(), before.state?.version as number, {
      reason: "Fictional rolled back correction",
      evidenceIds: [await screenshot()],
      actualDistanceM: "200000",
    }),
  ).rejects.toThrow("SYNTHETIC_SUBMISSION_FAILURE");
  expect(await correctionRows(r.tripId)).toEqual(before.rows);
  expect(await state(r.tripId)).toEqual(before.state);

  // A return through the proposal review fails while crediting: no review or decision remains.
  const proposed = await correct(r.tripId, { actualDistanceM: "200000" }),
    detail = await service.getProposal(dispatcher, r.tripId, proposed.data.id),
    pending = { rows: await correctionRows(r.tripId), state: await state(r.tripId) };
  await expect(
    faulty({
      qualifications: {
        replaceContributionsInTransaction: async () => {
          throw new Error("SYNTHETIC_CREDIT_FAILURE");
        },
      },
    }).proposalDecision(deputy, r.tripId, proposed.data.id, newId(), detail.version, {
      decision: "reject",
      reviewedRevisionId: detail.data.revisionId,
      reason: "Fictional rolled back return",
      tripDecision: "returned_for_fixes",
    }),
  ).rejects.toThrow("SYNTHETIC_CREDIT_FAILURE");
  expect(await correctionRows(r.tripId)).toEqual(pending.rows);
  expect(await state(r.tripId)).toEqual(pending.state);
  expect((await service.getProposal(dispatcher, r.tripId, proposed.data.id)).data.state).toBe(
    "pending",
  );
});

test("a declined or approved correction protects its screenshot until a year after the decision", async () => {
  const time = instant;
  try {
    for (const outcome of ["reject", "approve"] as const) {
      const r = await receive(heldPayload()),
        shot = await screenshot(),
        proposed = await correct(r.tripId, { actualDistanceM: "200000" }, owner, [shot]),
        detail = await service.getProposal(dispatcher, r.tripId, proposed.data.id),
        decidedAt = instant;
      await decideProposal(deputy, r.tripId, proposed.data.id, newId(), detail.version, {
        decision: outcome,
        reviewedRevisionId: detail.data.revisionId,
        reason: `Fictional ${outcome} of a cited screenshot`,
        ...(outcome === "reject" ? { tripDecision: "returned_for_fixes" as const } : {}),
      });
      const boundary = new Date(decidedAt);
      boundary.setUTCFullYear(boundary.getUTCFullYear() + 1);
      instant = decidedAt + 200 * 86400000;
      expect(await manual.reserveExpiry(shot)).toBe(false);
      instant = boundary.getTime() - 1;
      expect(await manual.reserveExpiry(shot)).toBe(false);
      instant = boundary.getTime();
      expect(await manual.reserveExpiry(shot)).toBe(true);
      instant = time;
    }
  } finally {
    instant = time;
  }
});

test("a final rejection refuses a manual revision and a report attached to the rejected trip (D2)", async () => {
  const submitted = await report();
  await decide(submitted.tripId, "reject");
  const fields = submitted.currentRevision.fields;
  if (!("origin" in fields)) throw new Error("SYNTHETIC_MANUAL_V2_REQUIRED");
  const rejected = await state(submitted.tripId);
  await expect(
    manual.reviseReport(owner, submitted.id, newId(), submitted.version, {
      fields: { ...fields, ...manualReferenceDates, actualDistanceM: "124000" },
      expectedTripVersion: rejected?.version as number,
    }),
  ).rejects.toMatchObject({ statusCode: 409 });
  // A telemetry trip rejected for good takes no new report either.
  const telemetry = await receive(heldPayload());
  await decide(telemetry.tripId, "reject");
  const final = await state(telemetry.tripId);
  await expect(
    manual.submitReport(owner, newId(), {
      fields: { ...fields, ...manualReferenceDates },
      targetTrip: { tripId: telemetry.tripId, expectedVersion: final?.version as number },
    }),
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(await state(telemetry.tripId)).toEqual(final);
  expect(await state(submitted.tripId)).toEqual(rejected);
});

test("a pending staff-authored resolution from before VTC-169 can still be approved or declined", async () => {
  for (const outcome of ["approve", "reject"] as const) {
    const r = await receive(heldPayload()),
      proposed = await correct(r.tripId, { actualDistanceM: "200000" });
    // Rewrite the driver's correction into the shape a released staff resolution left behind.
    await control.execute("UPDATE trip_proposals SET author_id=? WHERE id=?", [
      dispatcher.userId,
      proposed.data.id,
    ]);
    await control.execute(
      "UPDATE trip_resolutions SET author_id=? WHERE id=(SELECT resolution_id FROM trip_proposals WHERE id=?)",
      [dispatcher.userId, proposed.data.id],
    );
    await control.execute("DELETE FROM manual_correction_submissions WHERE id=?", [
      proposed.data.id,
    ]);
    const detail = await service.getProposal(deputy, r.tripId, proposed.data.id);
    expect(detail.data).toMatchObject({ authorId: dispatcher.userId, state: "pending" });
    // Its author never reviews it.
    await expect(
      service.proposalDecision(dispatcher, r.tripId, proposed.data.id, newId(), detail.version, {
        decision: outcome,
        reviewedRevisionId: detail.data.revisionId,
        reason: "Fictional self review",
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    const result = await service.proposalDecision(
      deputy,
      r.tripId,
      proposed.data.id,
      newId(),
      detail.version,
      {
        decision: outcome,
        reviewedRevisionId: detail.data.revisionId,
        reason: `Fictional ${outcome} of a released resolution`,
      },
    );
    expect((await service.getProposal(deputy, r.tripId, proposed.data.id)).data.state).toBe(
      outcome === "approve" ? "approved" : "rejected",
    );
    if (outcome === "approve") {
      expect(result.data).toMatchObject({ outcome: "accepted" });
      expect((await credit(r.tripId))?.credited).toBe(true);
    } else expect((await state(r.tripId))?.decision).toBe("pending_review");
  }
});

test("manual times and staff-only assignment IDs cannot fabricate qualification", async () => {
  const r = await report();
  await decide(r.tripId);
  // A manual report's times are reference values; only telemetry times can be corrected.
  await expect(
    correct(r.tripId, { actualStartAt: iso() }, owner, r.currentRevision.fields.evidenceIds),
  ).rejects.toMatchObject({ statusCode: 422 });
  const p = payload();
  p.snapshot.start = { utcMs: null, basis: "unknown", eventSeq: null };
  p.snapshot.evidence.startObserved = false;
  const t = await receive(p);
  await expect(
    correct(t.tripId, { qualificationAssignmentId: newId() } as Partial<S["TripCorrectionInput"]>),
  ).rejects.toMatchObject({ statusCode: 422 });
});

test("late telemetry and manual approval in both serialized orders preserve one canonical confirmed result", async () => {
  for (const telemetryFirst of [false, true]) {
    const r = await report(),
      p = payload();
    if (telemetryFirst) {
      await receive(p, owner, {
        tripId: r.tripId,
        expectedVersion: (await state(r.tripId))?.version as number,
      });
      expect((await state(r.tripId))?.decision).toBe("pending_review");
      expect(await credit(r.tripId)).toBeUndefined();
      await decide(r.tripId);
    } else {
      await decide(r.tripId);
      const before = await credit(r.tripId),
        saved = await state(r.tripId);
      await receive(p, owner, { tripId: r.tripId, expectedVersion: saved?.version as number });
      expect(await credit(r.tripId)).toEqual(before);
      expect((await state(r.tripId))?.currentFactId).toBe(saved?.currentFactId);
      expect((await state(r.tripId))?.correctionPending).toBe(true);
      const review = await service.review(dispatcher, r.tripId);
      expect(review.data.trip.summary.sourceKinds).toEqual(
        expect.arrayContaining(["manual", "ets2telemetry"]),
      );
      expect(review.data.trip.effectiveFacts?.provider).toBe("manual");
      expect(review.data.trip.effectiveFacts).not.toHaveProperty("recordedTelemetry");
      await decide(r.tripId);
      expect((await credit(r.tripId))?.attributionBasis).toBe("actual_start");
    }
  }
});
test("manual human review racing actual telemetry ingestion serializes without automatic manual approval or duplicate credit", async () => {
  const r = await report(),
    review = await service.review(dispatcher, r.tripId),
    p = payload();
  const value: S["DecisionInput"] = {
    decision: "accept",
    reviewedRevisionId: r.currentRevision.id,
    factRevisionId: review.data.factRevisionId,
    proposalId: null,
    reason: "Fictional concurrent source review",
  };
  const results = await Promise.allSettled([
    service.decide(dispatcher, r.tripId, newId(), review.version, value),
    receive(p, owner, { tripId: r.tripId, expectedVersion: review.version }),
  ]);
  expect(results.some((r) => r.status === "fulfilled")).toBe(true);
  for (const result of results)
    if (result.status === "rejected") expect(result.reason).toMatchObject({ statusCode: 409 });
  if (results[0]?.status === "rejected") {
    expect((await state(r.tripId))?.decision).toBe("pending_review");
    expect(await credit(r.tripId)).toBeUndefined();
  }
  if (results[1]?.status === "rejected")
    await receive(p, owner, {
      tripId: r.tripId,
      expectedVersion: (await state(r.tripId))?.version as number,
    });
  await decide(r.tripId);
  const current = await credit(r.tripId);
  expect(current?.credited).toBe(true);
  const [rows] = await control.execute<RowDataPacket[]>(
    "SELECT COUNT(*) n FROM trip_contributions WHERE trip_id=?",
    [r.tripId],
  );
  expect(Number(rows[0]?.n)).toBe(1);
});

test("audit, outbox and contribution failures roll back decision, credit, receipt and retention together", async () => {
  for (const phase of ["audit", "outbox", "contribution"] as const) {
    const r = await report(),
      before = await state(r.tripId);
    const table =
      phase === "audit"
        ? "audit_entries"
        : phase === "outbox"
          ? "outbox_events"
          : "trip_contributions";
    const predicate =
      phase === "audit"
        ? `subject_id <> ${control.escape(r.tripId)} OR operation <> 'report.reviewed'`
        : phase === "outbox"
          ? `aggregate_id <> ${control.escape(r.tripId)} OR type <> 'trip.decision_changed'`
          : `trip_id <> ${control.escape(r.tripId)} OR credited=0`;
    const [gate] = await control.execute<RowDataPacket[]>(
      "SELECT * FROM manual_review_gates WHERE trip_id=?",
      [r.tripId],
    );
    await control.query(
      `ALTER TABLE ${table} ADD CONSTRAINT synthetic_decision_failure CHECK (${predicate})`,
    );
    try {
      await expect(decide(r.tripId)).rejects.toBeTruthy();
    } finally {
      await control.query(`ALTER TABLE ${table} DROP CHECK synthetic_decision_failure`);
    }
    expect(await state(r.tripId)).toEqual(before);
    expect(await credit(r.tripId)).toBeUndefined();
    const [rows] = await control.execute<RowDataPacket[]>(
      "SELECT COUNT(*) n FROM trip_decisions WHERE trip_id=?",
      [r.tripId],
    );
    expect(Number(rows[0]?.n)).toBe(0);
    const [afterGate] = await control.execute<RowDataPacket[]>(
      "SELECT * FROM manual_review_gates WHERE trip_id=?",
      [r.tripId],
    );
    expect(afterGate).toEqual(gate);
  }
});

test("current ETag cannot approve a stale manual revision and revoked authority cannot replay a committed receipt", async () => {
  const r = await report(),
    old = await service.review(dispatcher, r.tripId);
  const fields = r.currentRevision.fields;
  if (!("origin" in fields)) throw Error("SYNTHETIC_MANUAL_V2_REQUIRED");
  const edited = await manual.reviseReport(owner, r.id, newId(), r.version, {
    fields: { ...fields, ...manualReferenceDates, actualDistanceM: "124000" },
    expectedTripVersion: (await state(r.tripId))?.version as number,
  });
  const current = await service.review(dispatcher, r.tripId);
  await expect(
    service.decide(dispatcher, r.tripId, newId(), current.version, {
      decision: "accept",
      reviewedRevisionId: old.data.trip.manualRevision?.id as string,
      factRevisionId: current.data.factRevisionId,
      proposalId: null,
      reason: "Fictional stale revision",
    }),
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(current.data.trip.manualRevision?.id).toBe(edited.currentRevision.id);
  const reviewer = await member(["dispatcher"]),
    key = newId();
  const value = {
    decision: "accept" as const,
    reviewedRevisionId: edited.currentRevision.id,
    factRevisionId: current.data.factRevisionId,
    proposalId: null,
    reason: "Fictional current review",
  };
  await service.decide(reviewer, r.tripId, key, current.version, value);
  await identity.administer(director, reviewer.userId, newId(), 1, {
    kind: "roles",
    roles: ["driver"],
  });
  await expect(
    service.decide(reviewer, r.tripId, key, current.version, value),
  ).rejects.toBeTruthy();
});

test("independent same-result adjudication invalidates obsolete merge reversal", async () => {
  const a = await receive(),
    b = await receive(),
    p = await state(a.tripId),
    s = await state(b.tripId),
    merged = await reconciliation.merge(director, newId(), {
      primaryTripId: a.tripId,
      secondaryTripId: b.tripId,
      primaryVersion: p?.version as number,
      secondaryVersion: s?.version as number,
      reason: "Fictional duplicate",
    });
  await decide(a.tripId);
  const current = await reconciliation.get(director, merged.data.id);
  await expect(
    reconciliation.reverse(director, merged.data.id, newId(), current.version, {
      primaryVersion: current.data.primaryVersion,
      secondaryVersion: current.data.secondaryVersion,
      reason: "Fictional obsolete reversal",
    }),
  ).rejects.toMatchObject({ statusCode: 409 });
});
test("every manual author in canonical aliases is forbidden from review or correction at every reviewer rank", async () => {
  for (const author of [
    await member(["driver", "dispatcher"]),
    await member(["driver", "deputy_director"]),
    director,
  ]) {
    const manualTrip = await report(author),
      primary = await receive(payload(), author);
    const a = await state(primary.tripId),
      b = await state(manualTrip.tripId);
    await reconciliation.merge(author.userId === director.userId ? dispatcher : director, newId(), {
      primaryTripId: primary.tripId,
      secondaryTripId: manualTrip.tripId,
      primaryVersion: a?.version as number,
      secondaryVersion: b?.version as number,
      reason: "Fictional alias authorship proof",
    });
    const review = await service.review(author, primary.tripId);
    expect(review.data.canDecide).toBe(false);
    await expect(decide(primary.tripId, "reject", author)).rejects.toMatchObject({
      statusCode: 403,
      publicCode: "SELF_REVIEW_FORBIDDEN",
    });
    // A group with a manual report is corrected through the report, never by a proposal.
    await expect(
      correct(primary.tripId, { actualDistanceM: "250000" }, author),
    ).rejects.toMatchObject({ statusCode: 409 });
  }
});

test("pre-0014 reconciliation snapshots without adjudication markers remain reversible until an independent decision", async () => {
  const historicalWriter = createReconciliation(
    unit,
    { key: key() },
    { identity, trips: tripsService, qualifications, manual },
    now,
  );
  for (const independentlyReviewed of [false, true]) {
    const a = await receive(payload("started")),
      b = await receive(payload("started"));
    const primary = await state(a.tripId),
      secondary = await state(b.tripId);
    expect(primary?.adjudicationVersion).toBe(0);
    expect(secondary?.adjudicationVersion).toBe(0);
    const merged = await historicalWriter.merge(director, newId(), {
      primaryTripId: a.tripId,
      secondaryTripId: b.tripId,
      primaryVersion: primary?.version as number,
      secondaryVersion: secondary?.version as number,
      reason: "Fictional retained legacy merge",
    });
    // Privileged synthetic fixture models the JSON shape committed by pre-0014 writers.
    // Application reverse must read it without rewriting the immutable apply snapshot.
    const [rows] = await control.execute<RowDataPacket[]>(
      "SELECT snapshot FROM reconciliation_history WHERE reconciliation_id=? AND version=1",
      [merged.data.id],
    );
    const snapshot =
      typeof rows[0]?.snapshot === "string" ? JSON.parse(rows[0].snapshot) : rows[0]?.snapshot;
    for (const row of [...snapshot.before, ...snapshot.after]) {
      delete row.adjudicationVersion;
      delete row.assessmentPending;
    }
    const legacy = JSON.stringify(snapshot);
    await control.execute(
      "UPDATE reconciliation_history SET snapshot=? WHERE reconciliation_id=? AND version=1",
      [legacy, merged.data.id],
    );
    if (independentlyReviewed) await decide(a.tripId, "reject");
    const current = await reconciliation.get(director, merged.data.id);
    const reverse = reconciliation.reverse(director, merged.data.id, newId(), current.version, {
      primaryVersion: current.data.primaryVersion,
      secondaryVersion: current.data.secondaryVersion,
      reason: "Fictional legacy compatibility check",
    });
    if (independentlyReviewed) await expect(reverse).rejects.toMatchObject({ statusCode: 409 });
    else {
      expect((await reverse).data.state).toBe("reversed");
      expect((await state(b.tripId))?.aliasOf).toBeNull();
    }
    const [unchanged] = await control.execute<RowDataPacket[]>(
      "SELECT snapshot FROM reconciliation_history WHERE reconciliation_id=? AND version=1",
      [merged.data.id],
    );
    const retained =
      typeof unchanged[0]?.snapshot === "string"
        ? JSON.parse(unchanged[0].snapshot)
        : unchanged[0]?.snapshot;
    expect(retained).toEqual(snapshot);
  }
});

test("review/proposal privacy, current ETag and strict HTTP preconditions use existing browser contracts", async () => {
  const r = await report(),
    app = await createApp({
      identity,
      trips: tripsService,
      tripDecisions: service,
      checkReadiness: async () => true,
    });
  try {
    const review = await app.inject({
      url: `/api/v1/trips/${r.tripId}/review`,
      headers: { cookie: directorCookie },
    });
    expect(review.statusCode).toBe(200);
    expect(review.headers.etag).toBe(`"v${(await state(r.tripId))?.version}"`);
    expect(review.json().data.trip.view).toBe("private");
    const missing = await app.inject({
      method: "POST",
      url: `/api/v1/trips/${r.tripId}/decisions`,
      headers: {
        cookie: directorCookie,
        "content-type": "application/json",
        "idempotency-key": newId(),
      },
      payload: {},
    });
    expect([403, 428]).toContain(missing.statusCode);
  } finally {
    await app.close();
  }
});
test("denied reviewer GET leaves trip, qualification, review work and safe effects unchanged", async () => {
  const r = await report(),
    login = await identity.login(`${owner.userId}@example.invalid`, password),
    cookie = login.cookies.map((c) => c.split(";", 1)[0]).join("; ");
  const snapshots = async () => {
    const [work] = await control.execute<RowDataPacket[]>(
      "SELECT * FROM trip_review_work WHERE trip_id=?",
      [r.tripId],
    );
    const [qualification] = await control.execute<RowDataPacket[]>(
      "SELECT * FROM qualification_assignments WHERE user_id=? ORDER BY game, assigned_at",
      [owner.userId],
    );
    const [effects] = await control.query<RowDataPacket[]>(
      "SELECT (SELECT COUNT(*) FROM audit_entries) audit,(SELECT COUNT(*) FROM outbox_events) outbox",
    );
    return { trip: await state(r.tripId), work, qualification, effects };
  };
  const before = await snapshots(),
    app = await createApp({
      identity,
      trips: tripsService,
      tripDecisions: service,
      checkReadiness: async () => true,
    });
  try {
    const response = await app.inject({
      url: `/api/v1/trips/${r.tripId}/review`,
      headers: { cookie },
    });
    expect(response.statusCode).toBe(403);
    expect(await snapshots()).toEqual(before);
  } finally {
    await app.close();
  }
});

test("bounded activation catch-up and duplicate worker passes have no duplicate decisions", async () => {
  await service.catchup();
  const q = createQueue(unit, [service.handler]);
  await runPass(q, new AbortController().signal);
  await runPass(q, new AbortController().signal);
  const [rows] = await control.query<RowDataPacket[]>(
    "SELECT complete FROM trip_decision_catchup WHERE id=1",
  );
  expect(Boolean(rows[0]?.complete)).toBe(true);
});
test("disabled source intervals restart bounded catch-up generations and resume/replay without duplicate terminal effects", async () => {
  const q = createQueue(unit, [service.handler]);
  await service.catchup();
  await runPass(q, new AbortController().signal);
  const catchupState = async () => {
    const [rows] = await control.query<RowDataPacket[]>(
      "SELECT * FROM trip_decision_catchup WHERE id=1",
    );
    return rows[0] as RowDataPacket;
  };
  const baseline = await catchupState();
  expect(Boolean(baseline.complete)).toBe(true);
  const catalogs = composedModules().catalogs;
  if (!catalogs) throw Error("SYNTHETIC_CATALOG_REQUIRED");
  const disabled = createTrips(unit, { cursorKey: key() }, { identity, catalogs });
  const p = payload(),
    confirmed = await receive(p),
    oldCredit = await credit(confirmed.tripId),
    oldFact = (await state(confirmed.tripId))?.currentFactId;
  const disabledStore = (p: Telemetry) =>
    retryTransaction(unit, (tx) =>
      disabled.storeInTransaction(tx, "ets2telemetry", p, {
        ownerUserId: owner.userId,
        connection: { state: "unknown", referenceId: null },
      }),
    );
  const ids: string[] = [];
  for (let n = 0; n < 26; n++) ids.push((await disabledStore(payload())).tripId);
  const revision = structuredClone(p);
  revision.eventId = newId();
  revision.revision++;
  revision.type = "trip.corrected";
  if (revision.snapshot.observedDistance.available)
    revision.snapshot.observedDistance.value = 223400;
  if (revision.snapshot.deliveredDistance.available)
    revision.snapshot.deliveredDistance.value = 223400;
  await disabledStore(revision);
  expect((await state(confirmed.tripId))?.assessmentPending).toBe(true);
  expect(await credit(confirmed.tripId)).toEqual(oldCredit);
  await service.catchup();
  await service.catchup();
  const started = await catchupState();
  expect(started.generation).toBe(Number(baseline.generation) + 1);
  expect(Boolean(started.complete)).toBe(false);
  const token = await q.acquireRunner();
  if (!token) throw Error("SYNTHETIC_RUNNER_BUSY");
  try {
    let first: Awaited<ReturnType<typeof q.claim>> = null;
    for (let n = 0; n < 100; n++) {
      const claim = await q.claim(token);
      if (!claim) break;
      const ref = claim.reference as {
        eventId: string | null;
        generation: number;
        cursor: string | null;
      };
      if (ref.eventId === null && ref.generation === started.generation) {
        first = claim;
        break;
      }
      await q.execute(claim);
    }
    if (!first) throw Error("SYNTHETIC_CATCHUP_MISSING");
    await unit.run((tx) =>
      unit
        .client(tx)
        .update(durableJobs)
        .set({ leaseUntil: "2000-01-01T00:00:00.000Z" })
        .where(eq(durableJobs.id, first.id)),
    );
    const reclaimed = await q.claim(token);
    expect(reclaimed?.id).toBe(first.id);
    expect(reclaimed?.leaseToken).not.toBe(first.leaseToken);
    if (!reclaimed) throw Error("SYNTHETIC_RECLAIM_MISSING");
    await q.execute(reclaimed);
    await expect(q.execute(first)).rejects.toBeTruthy();
    const page = await catchupState();
    expect(Boolean(page.complete)).toBe(false);
    expect(page.cursor).not.toBeNull();
  } finally {
    await q.releaseRunner(token);
  }
  await service.catchup();
  await runPass(q, new AbortController().signal);
  expect(Boolean((await catchupState()).complete)).toBe(true);
  for (const id of ids) {
    expect((await state(id))?.decision).toBe("accepted");
    expect((await state(id))?.assessmentPending).toBe(false);
  }
  expect((await state(confirmed.tripId))?.currentFactId).toBe(oldFact);
  expect((await state(confirmed.tripId))?.correctionPending).toBe(true);
  expect(await credit(confirmed.tripId)).toEqual(oldCredit);
  const complete = await catchupState();
  await service.catchup();
  expect(await catchupState()).toEqual(complete);
  const extra = await disabledStore(payload());
  await service.catchup();
  const current = await catchupState();
  expect(current.generation).toBe(Number(complete.generation) + 1);
  await unit.run((tx) =>
    q.enqueue(tx, {
      kind: "trips.reevaluate",
      schemaVersion: 1,
      consumer: "trip-reevaluation-v1",
      effectKey: `synthetic:obsolete:${newId()}`,
      eventId: null,
      reference: { eventId: null, generation: complete.generation, cursor: null },
      availableAt: "2000-01-01T00:00:00.000Z",
      maxAttempts: 5,
    }),
  );
  const next = await q.acquireRunner();
  if (!next) throw Error("SYNTHETIC_RUNNER_BUSY");
  try {
    const stale = await q.claim(next);
    if (!stale) throw Error("SYNTHETIC_STALE_JOB_MISSING");
    expect((stale.reference as { generation: number }).generation).toBe(complete.generation);
    await q.execute(stale);
    expect((await state(extra.tripId))?.decision).toBe("unassessed");
  } finally {
    await q.releaseRunner(next);
  }
  await runPass(q, new AbortController().signal);
  expect((await state(extra.tripId))?.decision).toBe("accepted");
  const before = await state(extra.tripId),
    creditBefore = await credit(extra.tripId);
  const counts = async () => {
    const [r] = await control.execute<RowDataPacket[]>(
      "SELECT (SELECT COUNT(*) FROM trip_decisions WHERE trip_id=?) decisions,(SELECT COUNT(*) FROM trip_history WHERE trip_id=?) history,(SELECT COUNT(*) FROM outbox_events WHERE aggregate_id=?) outbox",
      [extra.tripId, extra.tripId, extra.tripId],
    );
    return r;
  };
  const unchanged = await counts();
  await unit.run((tx) =>
    unit
      .client(tx)
      .update(trips)
      .set({ assessmentPending: true })
      .where(eq(trips.id, extra.tripId)),
  );
  await service.catchup();
  await runPass(q, new AbortController().signal);
  expect(await state(extra.tripId)).toEqual(before);
  expect(await credit(extra.tripId)).toEqual(creditBefore);
  expect(await counts()).toEqual(unchanged);
});

test("representative review/proposal/event fanout plans expose the intended bounded indexes", async () => {
  for (const [query, index] of [
    [
      "SELECT id FROM trip_proposals WHERE trip_id=? ORDER BY created_at DESC,id DESC LIMIT 25",
      "trip_proposal_page",
    ],
    [
      "SELECT trip_id FROM trip_event_associations WHERE event_id=? ORDER BY trip_id LIMIT 26",
      "trip_event_fanout",
    ],
    [
      "SELECT trip_id FROM trip_review_work WHERE pending=1 AND trip_id>? ORDER BY trip_id LIMIT 26",
      "trip_review_pending",
    ],
    [
      "SELECT id FROM trips WHERE assessment_pending=1 AND alias_of IS NULL AND id>? ORDER BY id LIMIT 26",
      "trip_assessment_pending",
    ],
    [
      "SELECT id FROM events WHERE trip_assessment_pending=1 ORDER BY id LIMIT 25",
      "event_trip_assessment_pending",
    ],
  ] as const) {
    const [plan] = await control.execute<RowDataPacket[]>(
      `EXPLAIN ${query}`,
      query.includes("?") ? [newId()] : [],
    );
    expect(plan[0]?.possible_keys).toContain(index);
    console.log(
      JSON.stringify({
        event: "trip_decision_query_plan",
        shape: index,
        access: plan[0]?.type,
        index: plan[0]?.key,
        rows: String(plan[0]?.rows),
      }),
    );
  }
});

test("leadership attendance links only current same-game canonical trip associations", async () => {
  const definition: S["EventInput"] = {
    title: "Fictional attendance trip",
    description: "Fictional trip association",
    game: "ets2",
    server: "Fictional server",
    organizer: "Fictional organizer",
    route: "Fictional route",
    meetingLocation: "Fictional meeting location",
    meetingAt: iso(),
    startsAt: new Date(instant + 3600000).toISOString(),
    endsAt: null,
    visibility: "members",
    originCityId: null,
    destinationCityId: null,
    prescribedCargoId: null,
    prescribedMassKg: null,
    prescribedTrailerTypeId: null,
  };
  const event = await events.create(director, newId(), definition);
  const eventId = event.data.event.id;
  const otherEventId = (await events.create(director, newId(), definition)).data.event.id;
  const [aliasId, selectedId, alternateId] = [newId(), newId(), newId()].sort() as [
    string,
    string,
    string,
  ];
  const wrongGameId = newId();
  const unlinkedId = newId();
  const staleAliasId = newId();
  const roots = [selectedId, alternateId, wrongGameId, unlinkedId];
  const aliases = [aliasId, staleAliasId];
  const trip = (id: string, ownerId = owner.userId) => ({
    id,
    ownerId,
    game: "ets2" as const,
    version: 1,
    outcome: "delivered" as const,
    recording: "complete" as const,
    decision: "pending_review" as const,
    reviewReasons: [],
    createdAt: iso(),
  });
  try {
    await unit.run(async (tx) => {
      const db = unit.client(tx);
      await db
        .insert(trips)
        .values([
          trip(selectedId),
          trip(alternateId),
          { ...trip(wrongGameId), game: "ats" },
          trip(unlinkedId, deputy.userId),
        ]);
      await db.insert(trips).values([
        { ...trip(aliasId), aliasOf: selectedId },
        { ...trip(staleAliasId, deputy.userId), aliasOf: unlinkedId },
      ]);
      await db
        .insert(tripEventAssociations)
        .values([...roots.slice(0, 3), ...aliases].map((tripId) => ({ tripId, eventId })));
    });

    const [plan] = await control.query<RowDataPacket[]>(
      `EXPLAIN SELECT t.owner_id, MIN(a.trip_id)
        FROM trip_event_associations a
        INNER JOIN trips t ON t.id=a.trip_id
        WHERE a.event_id=? AND t.alias_of IS NULL AND t.game=?
          AND t.owner_id IN (?,?)
        GROUP BY t.owner_id`,
      [eventId, "ets2", owner.userId, deputy.userId],
    );
    const associationPlan = plan.find((row) => row.table === "a");
    expect(String(associationPlan?.possible_keys)).toContain("trip_event_fanout");
    console.log(
      JSON.stringify({
        event: "trip_decision_query_plan",
        shape: "event_attendance_links",
        indexes: plan.map((row) => ({ access: row.type, index: row.key, estimatedRows: row.rows })),
      }),
    );

    const read = async (viewer: Actor) =>
      new Map(
        (await events.attendanceStage2(viewer, eventId, { limit: 100 })).data.items.map((row) => [
          row.member.id,
          row.tripId,
        ]),
      );
    expect((await read(director)).get(owner.userId)).toBe(selectedId);
    const app = await createApp({ identity, events, checkReadiness: async () => true });
    try {
      const attendance = await app.inject({
        url: `/api/v1/admin/events/${eventId}/attendance?view=stage2&limit=100`,
        headers: { cookie: directorCookie },
        remoteAddress: "192.0.2.26",
      });
      expect(attendance.statusCode).toBe(200);
      expect(attendance.json().data.items).toContainEqual(
        expect.objectContaining({
          member: expect.objectContaining({ id: owner.userId }),
          tripId: selectedId,
        }),
      );
    } finally {
      await app.close();
    }
    const deputyView = await read(deputy);
    expect(deputyView.get(owner.userId)).toBe(selectedId);
    expect(deputyView.get(deputy.userId)).toBeNull();
    await expect(read(dispatcher)).rejects.toMatchObject({ statusCode: 403 });
    await expect(read(owner)).rejects.toMatchObject({ statusCode: 403 });

    await unit.run((tx) =>
      unit
        .client(tx)
        .update(tripEventAssociations)
        .set({ eventId: otherEventId })
        .where(eq(tripEventAssociations.tripId, selectedId)),
    );
    expect((await read(director)).get(owner.userId)).toBe(alternateId);
    await unit.run((tx) =>
      unit
        .client(tx)
        .delete(tripEventAssociations)
        .where(eq(tripEventAssociations.tripId, alternateId)),
    );
    expect((await read(director)).get(owner.userId)).toBeNull();
  } finally {
    await unit.run(async (tx) => {
      const db = unit.client(tx);
      await db
        .delete(tripEventAssociations)
        .where(inArray(tripEventAssociations.tripId, [...roots, ...aliases]));
      await db.delete(trips).where(inArray(trips.id, aliases));
      await db.delete(trips).where(inArray(trips.id, roots));
    });
  }
});

test("only current confirmed attendance exempts an event trip from the level limits, fences obsolete support and freezes cancelled credit", async () => {
  const who = await member(),
    time = instant;
  try {
    const eventInput: S["EventInput"] = {
      title: "Fictional prescribed load",
      description: "Fictional attendance evidence",
      game: "ets2",
      server: "Synthetic",
      organizer: "Fictional company",
      route: "Synthetic route",
      meetingLocation: "Synthetic place",
      meetingAt: new Date(instant + 1800000).toISOString(),
      startsAt: new Date(instant + 3600000).toISOString(),
      endsAt: null,
      visibility: "members",
      originCityId: null,
      destinationCityId: null,
      prescribedCargoId: null,
      prescribedMassKg: "21000",
      prescribedTrailerTypeId: null,
    };
    const event = await events.create(director, newId(), eventInput),
      eventId = event.data.event.id;
    await events.respond(who, eventId, newId(), 1, { response: "participating" });
    const p = payload();
    if (p.snapshot.job.cargoMass.available) p.snapshot.job.cargoMass.value = 21000;
    const r = await receive(p, who);
    expect((await state(r.tripId))?.decision).toBe("rejected");
    const rsvp = await service.associate(
        who,
        r.tripId,
        newId(),
        (await state(r.tripId))?.version as number,
        { eventId },
      ),
      stale = await service.getProposal(dispatcher, r.tripId, rsvp.data.id);
    expect((await tripsService.list(who, { scope: "mine" })).items[0]).toMatchObject({
      id: r.tripId,
      event: null,
    });
    instant += 3600000;
    await events.setAttendance(director, eventId, newId(), 1, {
      members: [{ memberId: who.userId, attendance: "attended", note: null }],
    });
    await expect(
      decideProposal(dispatcher, r.tripId, stale.data.id, newId(), stale.version, {
        decision: "approve",
        reviewedRevisionId: stale.data.revisionId,
        reason: "Fictional obsolete attendance review",
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    const associated = await service.associate(
        who,
        r.tripId,
        newId(),
        (await state(r.tripId))?.version as number,
        { eventId },
      ),
      current = await service.getProposal(dispatcher, r.tripId, associated.data.id);
    const accepted = await decideProposal(
      dispatcher,
      r.tripId,
      current.data.id,
      newId(),
      current.version,
      {
        decision: "approve",
        reviewedRevisionId: current.data.revisionId,
        reason: "Fictional prescribed load confirmed",
      },
    );
    expect(accepted.data.outcome).toBe("accepted");
    // An event exception is an ordinary acceptance, never an over-limit override.
    expect(accepted.data).toMatchObject({
      acceptedOverLimits: false,
      reviewer: { id: dispatcher.userId },
    });
    expect(accepted.data.reasonCodes).not.toContain("accepted_over_limits");
    expect(accepted.data.basis.eventId).toBe(eventId);
    expect((await credit(r.tripId))?.credited).toBe(true);
    expect((await tripsService.list(who, { scope: "mine" })).items[0]).toMatchObject({
      id: r.tripId,
      event: { id: eventId, title: eventInput.title },
    });
    expect(await tripsService.detail(dispatcher, r.tripId)).toMatchObject({
      summary: { event: { id: eventId, title: eventInput.title } },
    });
    const publicRead = (await tripsService.list(who, { scope: "company", ownerId: who.userId }))
      .items[0];
    expect(publicRead?.id).toBe(r.tripId);
    expect(publicRead).not.toHaveProperty("event");
    expect(publicRead).not.toHaveProperty("gameMode");
    // A load other than the prescribed one is still a company event trip (VTC-157).
    const mismatch = payload();
    if (mismatch.snapshot.job.cargoMass.available) mismatch.snapshot.job.cargoMass.value = 22000;
    const other = await receive(mismatch, who),
      proposal = await service.associate(
        who,
        other.tripId,
        newId(),
        (await state(other.tripId))?.version as number,
        { eventId },
      ),
      detail = await service.getProposal(dispatcher, other.tripId, proposal.data.id);
    const otherLoad = await decideProposal(
      dispatcher,
      other.tripId,
      detail.data.id,
      newId(),
      detail.version,
      {
        decision: "approve",
        reviewedRevisionId: detail.data.revisionId,
        reason: "Fictional other event load",
      },
    );
    expect(otherLoad.data.outcome).toBe("accepted");
    expect((await credit(other.tripId))?.credited).toBe(true);
    const before = await credit(r.tripId);
    const renamed = "Fictional updated convoy title";
    await events.update(director, eventId, newId(), 1, {
      ...eventInput,
      title: renamed,
      prescribedMassKg: "22000",
    });
    const ownerTrips = await tripsService.list(who, { scope: "mine" });
    expect(ownerTrips.items.find((item) => item.id === r.tripId)?.event).toEqual({
      id: eventId,
      title: renamed,
    });
    await runPass(createQueue(unit, [service.handler]), new AbortController().signal);
    expect(await credit(r.tripId)).toEqual(before);
    expect((await state(r.tripId))?.correctionPending).toBe(true);
    await events.cancel(director, eventId, newId(), 2, "Fictional cancelled event");
    await runPass(createQueue(unit, [service.handler]), new AbortController().signal);
    expect(await credit(r.tripId)).toEqual(before);
    expect((await state(r.tripId))?.reviewHold).toBe(true);
  } finally {
    instant = time;
  }
});
test("event proposal references remain immutable and an old RR caller sees current event pins and attendance before assessment", async () => {
  const who = await member(),
    time = instant;
  try {
    const eventInput: S["EventInput"] = {
      title: "Fictional immutable event proposal",
      description: "Fictional current snapshot proof",
      game: "ets2",
      server: "Synthetic",
      organizer: "Synthetic",
      route: "Synthetic",
      meetingLocation: "Synthetic",
      meetingAt: new Date(instant + 1800000).toISOString(),
      startsAt: new Date(instant + 3600000).toISOString(),
      endsAt: null,
      visibility: "members",
      originCityId: null,
      destinationCityId: null,
      prescribedCargoId: ids.get("fixture_crates") as string,
      prescribedMassKg: "21000",
      prescribedTrailerTypeId: ids.get("fixture_box") as string,
    };
    const event = await events.create(director, newId(), eventInput),
      eventId = event.data.event.id,
      p = payload();
    if (p.snapshot.job.cargoMass.available) p.snapshot.job.cargoMass.value = 21000;
    const trip = await receive(p, who),
      initialVersion = (await state(trip.tripId))?.version as number,
      key = newId();
    const created = await service.associate(who, trip.tripId, key, initialVersion, { eventId }),
      original = await service.getProposal(dispatcher, trip.tripId, created.data.id);
    expect(original.data.eventAssociation).toMatchObject({ eventId, attendanceRevisionId: null });
    instant += 3600000;
    await events.setAttendance(director, eventId, newId(), 1, {
      members: [{ memberId: who.userId, attendance: "attended", note: null }],
    });
    const fresh = await service.associate(
        who,
        trip.tripId,
        newId(),
        (await state(trip.tripId))?.version as number,
        { eventId },
      ),
      detail = await service.getProposal(dispatcher, trip.tripId, fresh.data.id);
    expect(detail.data.eventAssociation?.attendanceRevisionId).not.toBeNull();
    await decideProposal(dispatcher, trip.tripId, detail.data.id, newId(), detail.version, {
      decision: "approve",
      reviewedRevisionId: detail.data.revisionId,
      reason: "Fictional current attendance and load",
    });
    const before = await credit(trip.tripId);
    let snapshotReady!: () => void, continueRead!: () => void;
    const ready = new Promise<void>((r) => {
        snapshotReady = r;
      }),
      proceed = new Promise<void>((r) => {
        continueRead = r;
      });
    const oldCaller = unit.run(async (tx) => {
      await unit.client(tx).select({ id: trips.id }).from(trips).where(eq(trips.id, trip.tripId));
      snapshotReady();
      await proceed;
      await identity.qualificationContextInTransaction(tx, [who.userId]);
      const current = await events.associateInTransaction(tx, who, {
        eventId,
        memberId: who.userId,
        game: "ets2",
      });
      const superseded = await events.associateInTransaction(tx, who, {
        eventId,
        memberId: who.userId,
        game: "ets2",
        eventRevisionId: detail.data.eventAssociation?.eventRevisionId as string,
        attendanceRevisionId: detail.data.eventAssociation?.attendanceRevisionId as string,
      });
      await service.assessInTransaction(tx, trip.tripId);
      return { current, superseded };
    });
    await ready;
    const peer = (async () => {
      try {
        await events.update(director, eventId, newId(), 1, {
          ...eventInput,
          prescribedMassKg: "22000",
        });
        await events.setAttendance(director, eventId, newId(), 2, {
          members: [{ memberId: who.userId, attendance: "attended", note: null }],
        });
      } finally {
        continueRead();
      }
    })();
    const settled = await Promise.allSettled([oldCaller, peer]);
    for (const result of settled) if (result.status === "rejected") throw result.reason;
    const result = settled[0];
    if (result?.status !== "fulfilled") throw Error("SYNTHETIC_CURRENT_READ_MISSING");
    expect(result.value.current.confirmedEvent).toMatchObject({
      prescribedCargoId: ids.get("fixture_crates"),
      prescribedMassKg: "22000",
      prescribedTrailerTypeId: ids.get("fixture_box"),
    });
    expect(result.value.current.attendanceRevisionId).not.toBe(
      detail.data.eventAssociation?.attendanceRevisionId,
    );
    expect(result.value.superseded.reviewRequired).toBe(true);
    expect(result.value.superseded.confirmedEvent).toBeNull();
    expect(await credit(trip.tripId)).toEqual(before);
    expect((await state(trip.tripId))?.reviewHold).toBe(true);
    const oldDetail = await service.getProposal(dispatcher, trip.tripId, original.data.id);
    expect(oldDetail.data.eventAssociation).toEqual(original.data.eventAssociation);
    expect(await service.associate(who, trip.tripId, key, initialVersion, { eventId })).toEqual(
      created,
    );
    await expect(
      decideProposal(dispatcher, trip.tripId, oldDetail.data.id, newId(), oldDetail.version, {
        decision: "approve",
        reviewedRevisionId: oldDetail.data.revisionId,
        reason: "Fictional superseded proposal",
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    const app = await createApp({
      identity,
      trips: tripsService,
      tripDecisions: service,
      checkReadiness: async () => true,
    });
    try {
      const detailResponse = await app.inject({
        url: `/api/v1/trips/${trip.tripId}/proposals/${original.data.id}`,
        headers: { cookie: directorCookie },
      });
      expect(detailResponse.statusCode).toBe(200);
      expect(detailResponse.json().data.eventAssociation).toEqual(original.data.eventAssociation);
      const list = await app.inject({
        url: `/api/v1/trips/${trip.tripId}/proposals`,
        headers: { cookie: directorCookie },
      });
      expect(list.statusCode).toBe(200);
      expect(
        list.json().data.items.find((p: { id: string }) => p.id === original.data.id)
          .eventAssociation,
      ).toEqual(original.data.eventAssociation);
    } finally {
      await app.close();
    }
  } finally {
    instant = time;
  }
});

test("Events support changes while decisions are disabled are durably caught up and RSVP cannot obsolete queued invalidation", async () => {
  const catalogs = composedModules().catalogs;
  if (!catalogs) throw Error("SYNTHETIC_CATALOG_REQUIRED");
  const offEvents = createEvents(unit, { cursorKey: key() }, { identity, catalogs }, now),
    who = await member(),
    time = instant,
    q = createQueue(unit, [service.handler]);
  try {
    const eventInput: S["EventInput"] = {
      title: "Fictional disabled-event interval",
      description: "Synthetic owning facade without adjudication callback",
      game: "ets2",
      server: "Synthetic",
      organizer: "Synthetic",
      route: "Synthetic",
      meetingLocation: "Synthetic",
      meetingAt: new Date(instant + 1800000).toISOString(),
      startsAt: new Date(instant + 3600000).toISOString(),
      endsAt: null,
      visibility: "members",
      originCityId: null,
      destinationCityId: null,
      prescribedCargoId: ids.get("fixture_crates") as string,
      prescribedMassKg: "21000",
      prescribedTrailerTypeId: ids.get("fixture_box") as string,
    };
    const created = await events.create(director, newId(), eventInput),
      eventId = created.data.event.id,
      p = payload();
    if (p.snapshot.job.cargoMass.available) p.snapshot.job.cargoMass.value = 21000;
    const trip = await receive(p, who);
    instant += 3600000;
    await events.setAttendance(director, eventId, newId(), 1, {
      members: [{ memberId: who.userId, attendance: "attended", note: null }],
    });
    const proposed = await service.associate(
        who,
        trip.tripId,
        newId(),
        (await state(trip.tripId))?.version as number,
        { eventId },
      ),
      detail = await service.getProposal(dispatcher, trip.tripId, proposed.data.id);
    await decideProposal(dispatcher, trip.tripId, detail.data.id, newId(), detail.version, {
      decision: "approve",
      reviewedRevisionId: detail.data.revisionId,
      reason: "Fictional confirmed supported event",
    });
    await runPass(q, new AbortController().signal);
    const before = await credit(trip.tripId);
    const support = async () => {
      const [rows] = await control.execute<RowDataPacket[]>(
        "SELECT trip_assessment_pending,trip_assessment_generation,change_sequence FROM events WHERE id=?",
        [eventId],
      );
      return rows[0] as RowDataPacket;
    };
    const jobs = async () => {
      const [rows] = await control.execute<RowDataPacket[]>(
        "SELECT COUNT(*) n FROM durable_jobs WHERE JSON_UNQUOTE(JSON_EXTRACT(reference,'$.eventId'))=?",
        [eventId],
      );
      return Number(rows[0]?.n);
    };
    const baseline = await support(),
      count = await jobs(),
      updateKey = newId(),
      updateValue = {
        ...eventInput,
        prescribedMassKg: "22000",
        meetingAt: new Date(instant + 1800000).toISOString(),
        startsAt: new Date(instant + 3600000).toISOString(),
      };
    expect(Number(baseline.trip_assessment_pending)).toBe(0);
    await offEvents.setAttendance(director, eventId, newId(), 2, {
      members: [
        {
          memberId: who.userId,
          attendance: "not_attended",
          note: "Fictional private attendance evidence",
        },
      ],
    });
    await offEvents.update(director, eventId, updateKey, 1, updateValue);
    const changed = await support();
    expect(Number(changed.trip_assessment_pending)).toBe(1);
    expect(Number(changed.trip_assessment_generation)).toBe(
      Number(baseline.trip_assessment_generation) + 2,
    );
    expect(await jobs()).toBe(count);
    expect(await credit(trip.tripId)).toEqual(before);
    expect((await state(trip.tripId))?.assessmentPending).toBe(false);
    await service.catchup();
    await service.catchup();
    expect(await jobs()).toBe(count + 1);
    expect(Number((await support()).trip_assessment_pending)).toBe(0);
    const queued = await support();
    await events.respond(who, eventId, newId(), 1, { response: "participating" });
    const rsvp = await support();
    expect(rsvp.trip_assessment_generation).toBe(queued.trip_assessment_generation);
    expect(Number(rsvp.change_sequence)).toBe(Number(queued.change_sequence) + 1);
    await runPass(q, new AbortController().signal);
    expect((await state(trip.tripId))?.reviewHold).toBe(true);
    expect(await credit(trip.tripId)).toEqual(before);
    await offEvents.update(director, eventId, updateKey, 1, updateValue);
    expect((await support()).trip_assessment_generation).toBe(rsvp.trip_assessment_generation);
    await offEvents.cancel(director, eventId, newId(), 2, "Fictional disabled cancellation");
    const cancelled = await support();
    expect(Number(cancelled.trip_assessment_generation)).toBe(
      Number(rsvp.trip_assessment_generation) + 1,
    );
    expect(Number(cancelled.trip_assessment_pending)).toBe(1);
    await service.catchup();
    await runPass(q, new AbortController().signal);
    expect(Number((await support()).trip_assessment_pending)).toBe(0);
    expect(await credit(trip.tripId)).toEqual(before);
    expect((await state(trip.tripId))?.correctionPending).toBe(true);
    const finalCount = await jobs();
    await service.catchup();
    await runPass(q, new AbortController().signal);
    expect(await jobs()).toBe(finalCount);
    expect(await credit(trip.tripId)).toEqual(before);
  } finally {
    instant = time;
  }
});

test("event fanout is bounded, disabled jobs pause, expired leases reclaim and duplicates preserve confirmed credit", async () => {
  const who = await member(),
    event = await events.create(director, newId(), {
      title: "Fictional fanout",
      description: "Synthetic bounded event invalidation",
      game: "ets2",
      server: "Synthetic",
      organizer: "Synthetic",
      route: "Synthetic",
      meetingLocation: "Synthetic",
      meetingAt: new Date(instant + 1800000).toISOString(),
      startsAt: new Date(instant + 3600000).toISOString(),
      endsAt: null,
      visibility: "members",
      originCityId: null,
      destinationCityId: null,
      prescribedCargoId: null,
      prescribedMassKg: null,
      prescribedTrailerTypeId: null,
    }),
    eventId = event.data.event.id,
    ids: string[] = [];
  for (let i = 0; i < 27; i++) {
    const r = await receive(payload(), who);
    ids.push(r.tripId);
  }
  await unit.run((tx) =>
    unit
      .client(tx)
      .insert(tripEventAssociations)
      .values(ids.map((tripId) => ({ tripId, eventId }))),
  );
  const before = await credit(ids[0] as string);
  await events.cancel(director, eventId, newId(), 1, "Fictional event invalidation");
  const paused = createQueue(unit, [], [], undefined, ["trips.reevaluate"]),
    pausedToken = await paused.acquireRunner();
  expect(pausedToken).not.toBeNull();
  try {
    expect(await paused.claim(pausedToken as string)).toBeNull();
  } finally {
    await paused.releaseRunner(pausedToken as string);
  }
  const q = createQueue(unit, [service.handler]),
    token = await q.acquireRunner();
  if (!token) throw Error("SYNTHETIC_RUNNER_BUSY");
  try {
    let first: Awaited<ReturnType<typeof q.claim>> = null;
    for (let i = 0; i < 100; i++) {
      const claim = await q.claim(token);
      if (!claim) break;
      const ref = claim.reference as { eventId: string; generation: number; cursor: string | null };
      if (ref.eventId === eventId && ref.generation === 2) {
        first = claim;
        break;
      }
      await q.execute(claim);
    }
    if (!first) throw Error("SYNTHETIC_EVENT_JOB_MISSING");
    await q.execute(first);
    const held = [];
    for (const id of ids) held.push(await state(id));
    expect(held.filter((t) => t?.correctionPending)).toHaveLength(25);
    await expect(q.execute(first)).rejects.toBeTruthy();
    let continuation: Awaited<ReturnType<typeof q.claim>> = null;
    for (let i = 0; i < 100; i++) {
      const claim = await q.claim(token);
      if (!claim) break;
      const ref = claim.reference as { eventId: string; generation: number; cursor: string | null };
      if (ref.eventId === eventId && ref.generation === 2 && ref.cursor !== null) {
        continuation = claim;
        break;
      }
      await q.execute(claim);
    }
    if (!continuation) throw Error("SYNTHETIC_CONTINUATION_MISSING");
    await unit.run((tx) =>
      unit
        .client(tx)
        .update(durableJobs)
        .set({ leaseUntil: "2000-01-01T00:00:00.000Z" })
        .where(eq(durableJobs.id, continuation.id)),
    );
    const reclaimed = await q.claim(token);
    expect(reclaimed?.id).toBe(continuation.id);
    expect(reclaimed?.leaseToken).not.toBe(continuation.leaseToken);
    if (!reclaimed) throw Error("SYNTHETIC_RECLAIM_MISSING");
    await q.execute(reclaimed);
    const completed = [];
    for (const id of ids) completed.push(await state(id));
    expect(completed.every((t) => t?.correctionPending)).toBe(true);
    expect(await credit(ids[0] as string)).toEqual(before);
  } finally {
    await q.releaseRunner(token);
  }
});
test("ambiguous COMMIT is returned once and durable receipt replay resolves committed decisions", async () => {
  const r = await report(),
    review = await service.review(dispatcher, r.tripId),
    commandKey = newId(),
    value: S["DecisionInput"] = {
      decision: "accept",
      reviewedRevisionId: r.currentRevision.id,
      factRevisionId: review.data.factRevisionId,
      proposalId: null,
      reason: "Fictional receipt loss",
    },
    receiptKey = key();
  let attempts = 0,
    loseReceipt = true;
  const faultUnit: UnitOfWork = {
    ...unit,
    run: async (work) => {
      attempts++;
      const result = await unit.run(work);
      if (loseReceipt) {
        loseReceipt = false;
        throw new TransactionCommitOutcomeUnknownError(
          new Error("SYNTHETIC_COMMITTED_RECEIPT_LOSS"),
        );
      }
      return result;
    },
  };
  const faultService = createTripDecisions(
    faultUnit,
    { key: receiptKey },
    {
      identity,
      trips: tripsService,
      qualifications,
      manual,
      events,
    },
    now,
  );
  await expect(
    faultService.decide(dispatcher, r.tripId, commandKey, review.version, value),
  ).rejects.toBeInstanceOf(TransactionCommitOutcomeUnknownError);
  expect(attempts).toBe(1);
  const before = await credit(r.tripId),
    replayed = await faultService.decide(dispatcher, r.tripId, commandKey, review.version, value);
  expect(replayed.data.outcome).toBe("accepted");
  expect(await credit(r.tripId)).toEqual(before);
});
function composedModules(admissions?: AdmissionsConfig, stage3 = false) {
  return composeIdentity(
    unit,
    { secret: key(), origin, production: false },
    undefined,
    admissions,
    false,
    { cursorKey: key() },
    { cursorKey: key() },
    undefined,
    { key: key(), maxFilesPerReport: 5, policyRevision: 1, orphanGraceMs: 60000 },
    {},
    { cursorKey: key() },
    { key: key() },
    { key: key() },
    undefined,
    undefined,
    undefined,
    stage3,
  );
}

test("production composition orders source reconciliation and assessment without a first outbox subscriber", async () => {
  const who = await member(),
    composed = composedModules();
  if (!composed.trips || !composed.tripDecisions) throw Error("SYNTHETIC_COMPOSITION_MISSING");
  const target = composed.trips;
  const p = payload(),
    result = await retryTransaction(unit, (tx) =>
      target.storeInTransaction(tx, "ets2telemetry", p, {
        ownerUserId: who.userId,
        connection: { state: "unknown", referenceId: null },
      }),
    );
  expect((await state(result.tripId))?.decision).toBe("accepted");
  expect((await credit(result.tripId))?.credited).toBe(true);
  expect((await composed.jobsQueue.inspect()).boundConsumers).toBe(0);
});
test("current production merge and immediate reverse preserve coherent final versions, evaluation and authoritative progress", async () => {
  const composed = composedModules();
  if (
    !composed.trips ||
    !composed.tripDecisions ||
    !composed.reconciliation ||
    !composed.qualifications ||
    !composed.catalogs
  )
    throw Error("SYNTHETIC_COMPOSITION_MISSING");
  const realTrips = composed.trips,
    decisions = composed.tripDecisions,
    recon = composed.reconciliation;
  const sourceOnly = createTrips(
    unit,
    { cursorKey: key() },
    { identity: composed.identity, catalogs: composed.catalogs },
  );
  for (const scenario of ["open", "violation", "accepted"] as const) {
    const who = await member(),
      results = [];
    for (let n = 0; n < 2; n++) {
      const p = payload(scenario === "open" ? "started" : "completed");
      if (scenario === "violation" && p.snapshot.job.cargoMass.available)
        p.snapshot.job.cargoMass.value = 21000;
      const source = scenario === "accepted" ? realTrips : sourceOnly;
      results.push(
        await retryTransaction(unit, (tx) =>
          source.storeInTransaction(tx, "ets2telemetry", p, {
            ownerUserId: who.userId,
            connection: { state: "unknown", referenceId: null },
          }),
        ),
      );
    }
    const leftId = results[0]?.tripId as string,
      rightId = results[1]?.tripId as string;
    const merge = async () =>
      recon.merge(director, newId(), {
        primaryTripId: leftId,
        secondaryTripId: rightId,
        primaryVersion: (await state(leftId))?.version as number,
        secondaryVersion: (await state(rightId))?.version as number,
        reason: "Fictional coherent current merge",
      });
    const merged = await merge(),
      appliedLeft = await state(leftId),
      appliedRight = await state(rightId);
    expect(merged.data.primaryVersion).toBe(appliedLeft?.version);
    expect(merged.data.secondaryVersion).toBe(appliedRight?.version);
    const [rows] = await control.execute<RowDataPacket[]>(
      "SELECT snapshot FROM reconciliation_history WHERE reconciliation_id=? AND version=1",
      [merged.data.id],
    );
    const snapshot =
      typeof rows[0]?.snapshot === "string" ? JSON.parse(rows[0].snapshot) : rows[0]?.snapshot;
    for (const saved of snapshot.after) expect(await state(saved.id)).toEqual(saved);
    if (scenario === "violation") expect(appliedLeft?.decision).toBe("rejected");
    const fresh = await recon.get(director, merged.data.id),
      reversed = await recon.reverse(director, merged.data.id, newId(), fresh.version, {
        primaryVersion: fresh.data.primaryVersion,
        secondaryVersion: fresh.data.secondaryVersion,
        reason: "Fictional immediate coherent reverse",
      });
    const finalLeft = await state(leftId),
      finalRight = await state(rightId);
    expect(reversed.data.primaryVersion).toBe(finalLeft?.version);
    expect(reversed.data.secondaryVersion).toBe(finalRight?.version);
    expect(finalRight?.aliasOf).toBeNull();
    for (const id of [leftId, rightId]) {
      const final = await state(id),
        review = await decisions.review(dispatcher, id),
        contribution = await credit(id);
      expect(review.version).toBe(final?.version);
      expect(review.data.trip.summary.decision).toBe(final?.decision);
      expect(review.data.evaluation.factRevisionId).toBe(final?.currentFactId);
      if (scenario === "accepted") {
        expect(final?.decision).toBe("accepted");
        expect(contribution?.credited).toBe(true);
        expect(contribution?.factId).toBe(final?.currentFactId);
      } else {
        expect(final?.decision).toBe(scenario === "violation" ? "rejected" : "pending_review");
        expect(contribution?.credited ?? false).toBe(false);
      }
    }
    const progress = (
      await composed.qualifications.memberQualifications(director, who.userId)
    ).items.find((item) => item.game === "ets2")?.progress;
    expect(progress?.trips).toBe(scenario === "accepted" ? 2 : 0);
    if (scenario === "accepted") {
      const mergedAgain = await merge(),
        review = await decisions.review(dispatcher, leftId);
      await decisions.decide(dispatcher, leftId, newId(), review.version, {
        decision: "accept",
        reviewedRevisionId: review.data.factRevisionId,
        factRevisionId: review.data.factRevisionId,
        proposalId: null,
        reason: "Fictional later independent same outcome",
      });
      const current = await recon.get(director, mergedAgain.data.id);
      await expect(
        recon.reverse(director, mergedAgain.data.id, newId(), current.version, {
          primaryVersion: current.data.primaryVersion,
          secondaryVersion: current.data.secondaryVersion,
          reason: "Fictional obsolete current reversal",
        }),
      ).rejects.toMatchObject({ statusCode: 409 });
    }
  }
});

test("calendar-year renewed decisions and a pending driver correction retain screenshots; committed deletion reservation rejects reopening", async () => {
  const r = await report(),
    id = r.currentRevision.fields.evidenceIds[0] as string,
    time = instant;
  await decide(r.tripId);
  const primary = await receive(),
    p = await state(primary.tripId),
    alias = await state(r.tripId);
  await reconciliation.merge(director, newId(), {
    primaryTripId: primary.tripId,
    secondaryTripId: r.tripId,
    primaryVersion: p?.version as number,
    secondaryVersion: alias?.version as number,
    reason: "Fictional group retention proof",
  });
  const effectiveId = primary.tripId;
  await decide(effectiveId);
  expect((await state(r.tripId))?.aliasOf).toBe(effectiveId);
  const corrected = await report(),
    cited = corrected.currentRevision.fields.evidenceIds[0] as string;
  await decide(corrected.tripId);
  try {
    instant += 364 * 86400000;
    expect(await manual.reserveExpiry(id)).toBe(false);
    instant += 2 * 86400000;
    await decide(effectiveId);
    expect(await manual.reserveExpiry(id)).toBe(false);
    const proposed = await correct(
      corrected.tripId,
      { actualDistanceM: "200000" },
      owner,
      [cited],
      "Fictional renewed review",
    );
    instant += 400 * 86400000;
    expect(await manual.reserveExpiry(cited)).toBe(false);
    await unit.run((tx) =>
      unit
        .client(tx)
        .update(manualEvidence)
        .set({ state: "deleting" })
        .where(eq(manualEvidence.id, cited)),
    );
    const detail = await service
      .getProposal(dispatcher, corrected.tripId, proposed.data.id)
      .catch((e) => e);
    expect(detail).toMatchObject({ statusCode: 503, publicCode: "EVIDENCE_TRANSITION" });
    await expect(decide(corrected.tripId)).rejects.toMatchObject({
      statusCode: 503,
      publicCode: "EVIDENCE_TRANSITION",
    });
  } finally {
    instant = time;
  }
});

test("HTTP rejection of a driver correction before a first terminal decision preserves state and replays the actual ProposalReview", async () => {
  const r = await receive(heldPayload()),
    id = r.tripId,
    before = await state(id);
  const proposalKey = newId(),
    proposalInput = {
      reason: "Fictional pre-decision correction",
      evidenceIds: [],
      actualDistanceM: "200000",
    };
  const p = await service.propose(owner, id, proposalKey, before?.version as number, proposalInput),
    detail = await service.getProposal(dispatcher, id, p.data.id),
    token = csrfProtection(identity.config).issue({ cookie: directorCookie }, director).token,
    commandKey = newId(),
    body = {
      decision: "reject",
      reviewedRevisionId: detail.data.revisionId,
      reason: "Fictional insufficient correction evidence",
    };
  const app = await createApp({
    identity,
    trips: tripsService,
    tripDecisions: service,
    checkReadiness: async () => true,
  });
  try {
    const request = {
      method: "POST" as const,
      url: `/api/v1/trips/${id}/proposals/${p.data.id}/decisions`,
      headers: {
        cookie: directorCookie,
        origin,
        "content-type": "application/json",
        "x-csrf-token": token,
        "idempotency-key": commandKey,
        "if-match": `"v${detail.version}"`,
      },
      payload: body,
    };
    const response = await app.inject(request);
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toMatchObject({
      id: p.data.id,
      kind: "resolution",
      state: "rejected",
      review: {
        decision: "reject",
        reviewedRevisionId: detail.data.revisionId,
        reviewerId: director.userId,
      },
    });
    expect(response.json().data).not.toHaveProperty("outcome");
    const replay = await app.inject(request);
    expect(replay.statusCode).toBe(200);
    expect(replay.json().data).toEqual(response.json().data);
    expect(replay.headers.etag).toBe(response.headers.etag);
    expect((await state(id))?.decision).toBe(before?.decision);
    expect((await state(id))?.currentFactId).toBe(before?.currentFactId);
    expect(await credit(id)).toBeUndefined();
    expect((await service.getProposal(dispatcher, id, p.data.id)).data.state).toBe("rejected");
    expect(
      await service.propose(owner, id, proposalKey, before?.version as number, proposalInput),
    ).toEqual(p);
    const [receipts] = await control.execute<RowDataPacket[]>(
      "SELECT result FROM trip_decision_commands WHERE actor_id=? AND `key`=?",
      [owner.userId, proposalKey],
    );
    const stored =
      typeof receipts[0]?.result === "string"
        ? JSON.parse(receipts[0].result)
        : receipts[0]?.result;
    expect(stored).toEqual({
      kind: "command",
      id: p.data.id,
      version: p.version,
      reviewed: false,
    });
    const [decisions] = await control.execute<RowDataPacket[]>(
      "SELECT COUNT(*) n FROM trip_decisions WHERE trip_id=?",
      [id],
    );
    expect(Number(decisions[0]?.n)).toBe(0);
    const [events] = await control.execute<RowDataPacket[]>(
      "SELECT COUNT(*) n FROM outbox_events WHERE type='trip.proposal_reviewed' AND aggregate_id=?",
      [id],
    );
    expect(Number(events[0]?.n)).toBe(1);
  } finally {
    await app.close();
  }
});

test("a driver-corrected telemetry start approved by staff records explicit provenance and real historical credit without changing source time", async () => {
  const p = payload();
  p.snapshot.start = { utcMs: null, basis: "unknown", eventSeq: null };
  p.snapshot.evidence.startObserved = false;
  const r = await receive(p),
    fields = ((await privateTrip(owner, r.tripId)).correction?.fields ?? []).map((f) => f.field);
  expect(fields).toContain("actualStartAt");
  // The observed completion is confirmed, so it is locked.
  expect(fields).not.toContain("actualCompletedAt");
  await expect(correct(r.tripId, { actualCompletedAt: iso() })).rejects.toMatchObject({
    statusCode: 422,
  });
  const proposed = await correct(
      r.tripId,
      {
        actualStartAt: new Date(instant - 60000).toISOString(),
        ...(fields.includes("actualDistanceM") ? { actualDistanceM: "123400" } : {}),
      },
      owner,
      [],
      "Fictional reviewed structured time evidence",
    ),
    detail = await service.getProposal(dispatcher, r.tripId, proposed.data.id),
    approved = await decideProposal(deputy, r.tripId, detail.data.id, newId(), detail.version, {
      decision: "approve",
      reviewedRevisionId: detail.data.revisionId,
      reason: "Fictional confirmed historical start",
    });
  expect(approved.data.outcome).toBe("accepted");
  expect(approved.data.basis.attributionBasis).toBe("staff_resolution");
  expect((await credit(r.tripId))?.attributionBasis).toBe("staff_resolution");
  const [source] = await control.execute<RowDataPacket[]>(
    "SELECT start_utc,start_basis,start_verified FROM trip_facts WHERE message_id=?",
    [r.sourceRecordId],
  );
  expect(source[0]?.start_utc).toBeNull();
  expect(source[0]?.start_basis).toBe("unknown");
  expect(Boolean(source[0]?.start_verified)).toBe(false);
});

test("current reviewer GET stays coherent after ownership discovery establishes an old RR snapshot", async () => {
  // An accepted manual report takes successive driver corrections.
  const reported = await report(),
    trip = { tripId: reported.tripId },
    tripEvidence = reported.currentRevision.fields.evidenceIds;
  await decide(trip.tripId);
  let ready!: () => void,
    resume!: () => void,
    gate = true;
  const discovered = new Promise<void>((r) => {
      ready = r;
    }),
    proceed = new Promise<void>((r) => {
      resume = r;
    });
  const observed = createTripDecisions(
    unit,
    service.config,
    {
      identity,
      qualifications,
      manual,
      events,
      trips: {
        ...tripsService,
        contributions: {
          ...tripsService.contributions,
          owners: async (tx, ids) => {
            const result = await tripsService.contributions.owners(tx, ids);
            if (gate && ids.includes(trip.tripId)) {
              gate = false;
              ready();
              await proceed;
            }
            return result;
          },
        },
      },
    },
    now,
  );
  const app = await createApp({
    identity,
    trips: tripsService,
    tripDecisions: observed,
    checkReadiness: async () => true,
  });
  try {
    await app.ready();
  } catch (error) {
    await app.close();
    throw error;
  }
  const response = app
    .inject({ url: `/api/v1/trips/${trip.tripId}/review`, headers: { cookie: directorCookie } })
    .then((r) => r);
  let pendingId!: string;
  try {
    await Promise.race([
      discovered,
      response.then(() => {
        throw Error("SYNTHETIC_REVIEW_RENDEZVOUS_NOT_REACHED");
      }),
    ]);
    try {
      await resolveDistance(trip.tripId, "200000", { evidenceIds: tripEvidence });
      pendingId = (await correct(trip.tripId, { actualDistanceM: "210000" }, owner, tripEvidence))
        .data.id;
    } finally {
      resume();
    }
    const http = await response,
      current = await state(trip.tripId),
      detail = await service.review(director, trip.tripId);
    expect(http.statusCode).toBe(200);
    expect(http.headers.etag).toBe(`"v${current!.version}"`);
    expect(http.json().data).toEqual(detail.data);
    expect(http.json().data.trip.summary).toMatchObject({
      version: current!.version,
      decision: "accepted",
      actualDistanceM: "200000",
    });
    expect(http.json().data.factRevisionId).toBe(current!.currentFactId);
    expect(http.json().data.trip.pendingProposalId).toBe(pendingId);
    expect(
      http
        .json()
        .data.trip.decisions.some(
          (d: S["Decision"]) => d.basis.factRevisionId === current!.currentFactId,
        ),
    ).toBe(true);
    expect((await credit(trip.tripId))?.actualDistanceM).toBe("200000.000000000000000000");
  } finally {
    resume();
    await response;
    await app.close();
  }
});

test("closing one pending proposal keeps current guards and every other pending hold across approval and declines", async () => {
  for (const order of ["approve-correction", "decline-legacy-first"] as const) {
    const r = await report(),
      evidence = r.currentRevision.fields.evidenceIds;
    await decide(r.tripId);
    const proposed = await correct(r.tripId, { actualDistanceM: "200000" }, owner, evidence),
      a = (await service.getProposal(dispatcher, r.tripId, proposed.data.id)).data,
      legacy = await legacyRequest(r.tripId, "Fictional old-format request");
    let row = (await state(r.tripId))!;
    const approval = {
      decision: "approve" as const,
      reviewedRevisionId: a.revisionId,
      reason: "Fictional current correction",
    };
    await expect(
      service.proposalDecision(deputy, r.tripId, a.id, newId(), row.version - 1, approval),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      service.proposalDecision(deputy, r.tripId, a.id, newId(), row.version, {
        ...approval,
        reviewedRevisionId: newId(),
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    // An old-format request has no values to apply: it can only be declined.
    await expect(
      service.proposalDecision(deputy, r.tripId, legacy.proposalId, newId(), row.version, {
        decision: "approve",
        reviewedRevisionId: legacy.revisionId,
        reason: "Fictional old-format approval",
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    if (order === "approve-correction") {
      await decideProposal(deputy, r.tripId, a.id, newId(), row.version, approval);
      expect((await credit(r.tripId))?.actualDistanceM).toBe("200000.000000000000000000");
      expect((await state(r.tripId))?.reviewHold).toBe(true);
      expect((await state(r.tripId))?.correctionPending).toBe(true);
    }
    row = (await state(r.tripId))!;
    const beforeCredit = await credit(r.tripId),
      commandKey = newId(),
      decline = {
        decision: "reject" as const,
        reviewedRevisionId: legacy.revisionId,
        reason: "Fictional old-format decline",
      };
    const closed = await service.proposalDecision(
      deputy,
      r.tripId,
      legacy.proposalId,
      commandKey,
      row.version,
      decline,
    );
    expect((await service.getProposal(dispatcher, r.tripId, legacy.proposalId)).data.state).toBe(
      "rejected",
    );
    expect(await credit(r.tripId)).toEqual(beforeCredit);
    expect(
      await service.proposalDecision(
        deputy,
        r.tripId,
        legacy.proposalId,
        commandKey,
        row.version,
        decline,
      ),
    ).toEqual(closed);
    const request = await manual.corrections(owner, r.tripId, {}, legacy.requestId);
    if (!("data" in request)) throw Error("SYNTHETIC_CORRECTION_DETAIL_REQUIRED");
    expect(request.data.history.map((h) => h.status)).toEqual(["pending", "declined"]);
    if (order === "decline-legacy-first") {
      expect((await state(r.tripId))?.reviewHold).toBe(true);
      expect((await service.review(dispatcher, r.tripId)).data.trip.pendingProposalId).toBe(a.id);
      const current = (await state(r.tripId))!;
      await service.proposalDecision(deputy, r.tripId, a.id, newId(), current.version, {
        decision: "reject",
        reviewedRevisionId: a.revisionId,
        reason: "Fictional declined correction",
      });
      expect(await credit(r.tripId)).toEqual(beforeCredit);
      expect((await state(r.tripId))?.decision).toBe("accepted");
    }
    const final = await state(r.tripId),
      review = await service.review(dispatcher, r.tripId);
    expect(final?.reviewHold).toBe(false);
    expect(final?.correctionPending).toBe(false);
    expect(review.data.trip.pendingProposalId).toBeNull();
    const [work] = await control.execute<RowDataPacket[]>(
      "SELECT pending FROM trip_review_work WHERE trip_id=?",
      [r.tripId],
    );
    expect(Number(work[0]?.pending)).toBe(0);
  }
});

test("staff cannot create resolutions or text-only requests; legacy requests stay readable and only declinable", async () => {
  const r = await report(),
    evidence = r.currentRevision.fields.evidenceIds;
  await decide(r.tripId);
  for (const actor of [dispatcher, deputy, director])
    await expect(
      correct(r.tripId, { actualDistanceM: "200000" }, actor, evidence),
    ).rejects.toSatisfy(refusedFor([403, 404]));
  // A manual base needs one of the report's own screenshots.
  await expect(correct(r.tripId, { actualDistanceM: "200000" })).rejects.toMatchObject({
    statusCode: 422,
  });
  const legacy = await legacyRequest(r.tripId, "Fictional owner correction request");
  const review = await service.review(dispatcher, r.tripId);
  expect(review.data.trip.pendingProposalId).toBe(legacy.proposalId);
  expect((await service.getProposal(dispatcher, r.tripId, legacy.proposalId)).data).toMatchObject({
    kind: "correction_request",
    correctionRequestId: legacy.requestId,
    changes: null,
  });
  // A pending old-format request blocks a new correction until staff decline it.
  await expect(
    correct(r.tripId, { actualDistanceM: "200000" }, owner, evidence),
  ).rejects.toMatchObject({ statusCode: 409 });
  const app = await createApp({
    identity,
    trips: tripsService,
    tripDecisions: service,
    manualReports: manual,
    checkReadiness: async () => true,
  });
  try {
    const token = csrfProtection(identity.config).issue({ cookie: directorCookie }, director).token;
    for (const url of [
      `/api/v1/trips/${r.tripId}/resolution-proposals`,
      `/api/v1/trips/${r.tripId}/correction-requests`,
    ]) {
      const response = await app.inject({
        method: "POST",
        url,
        headers: {
          cookie: directorCookie,
          origin,
          "content-type": "application/json",
          "x-csrf-token": token,
          "idempotency-key": newId(),
          "if-match": `"v${review.version}"`,
        },
        payload: { reason: "Fictional removed command", evidenceIds: [], actualDistanceM: "1" },
      });
      expect(response.statusCode, url).toBe(404);
    }
    const detailHttp = await app.inject({
      url: `/api/v1/trips/${r.tripId}/correction-requests/${legacy.requestId}`,
      headers: { cookie: directorCookie },
    });
    const listHttp = await app.inject({
      url: `/api/v1/trips/${r.tripId}/correction-requests`,
      headers: { cookie: directorCookie },
    });
    expect(detailHttp.statusCode).toBe(200);
    expect(listHttp.statusCode).toBe(200);
    expect(detailHttp.json().data).toMatchObject({ id: legacy.requestId, status: "pending" });
    expect(
      listHttp
        .json()
        .data.items.some((p: S["ManualCorrectionRequest"]) => p.id === legacy.requestId),
    ).toBe(true);
  } finally {
    await app.close();
  }
  instant += 1000;
  await service.proposalDecision(
    deputy,
    r.tripId,
    legacy.proposalId,
    newId(),
    (await state(r.tripId))!.version,
    {
      decision: "reject",
      reviewedRevisionId: legacy.revisionId,
      reason: "Fictional direct disposition",
    },
  );
  const declined = await manual.corrections(owner, r.tripId, {}, legacy.requestId);
  if (!("data" in declined)) throw Error("SYNTHETIC_CORRECTION_DETAIL_REQUIRED");
  expect(declined.data.status).toBe("declined");
  expect(declined.data.history.map((h) => h.status)).toEqual(["pending", "declined"]);
  expect((await state(r.tripId))?.decision).toBe("accepted");
  // The driver now proposes values instead.
  const proposed = await correct(r.tripId, { actualDistanceM: "200000" }, owner, evidence);
  expect((await service.getProposal(dispatcher, r.tripId, proposed.data.id)).data).toMatchObject({
    kind: "resolution",
    authorId: owner.userId,
    correctionRequestId: null,
  });
});

test("a downstream failure rolls back a correction approval with its review, credit, retention and permanent receipt", async () => {
  for (const failure of ["review", "outbox"] as const) {
    const r = await report(),
      evidence = r.currentRevision.fields.evidenceIds;
    await decide(r.tripId);
    const proposal = await correct(r.tripId, { actualDistanceM: "200000" }, owner, evidence),
      detail = await service.getProposal(dispatcher, r.tripId, proposal.data.id),
      commandKey = newId(),
      input = {
        decision: "approve" as const,
        reviewedRevisionId: detail.data.revisionId,
        reason: "Fictional atomic review",
      };
    async function snapshot() {
      const [gate] = await control.execute<RowDataPacket[]>(
        "SELECT * FROM manual_review_gates WHERE trip_id=?",
        [r.tripId],
      );
      const [counts] = await control.execute<RowDataPacket[]>(
        "SELECT (SELECT COUNT(*) FROM trip_proposal_reviews WHERE proposal_id IN (SELECT id FROM trip_proposals WHERE trip_id=?)) reviews,(SELECT COUNT(*) FROM trip_decision_commands WHERE actor_id=? AND `key`=?) receipts,(SELECT COUNT(*) FROM audit_entries) audit,(SELECT COUNT(*) FROM outbox_events) outbox",
        [r.tripId, deputy.userId, commandKey],
      );
      return { trip: await state(r.tripId), credit: await credit(r.tripId), gate, counts };
    }
    const before = await snapshot(),
      table = failure === "review" ? "trip_proposal_reviews" : "outbox_events",
      predicate =
        failure === "review"
          ? `proposal_id<>${control.escape(proposal.data.id)}`
          : `aggregate_id<>${control.escape(r.tripId)} OR type<>'trip.proposal_reviewed'`;
    await control.query(
      `ALTER TABLE ${table} ADD CONSTRAINT synthetic_linked_failure CHECK (${predicate})`,
    );
    try {
      await expect(
        service.proposalDecision(
          deputy,
          r.tripId,
          proposal.data.id,
          commandKey,
          detail.version,
          input,
        ),
      ).rejects.toBeTruthy();
    } finally {
      await control.query(`ALTER TABLE ${table} DROP CHECK synthetic_linked_failure`);
    }
    expect(await snapshot()).toEqual(before);
    const committed = await service.proposalDecision(
      deputy,
      r.tripId,
      proposal.data.id,
      commandKey,
      detail.version,
      input,
    );
    expect(
      await service.proposalDecision(
        deputy,
        r.tripId,
        proposal.data.id,
        commandKey,
        detail.version,
        input,
      ),
    ).toEqual(committed);
    expect((await credit(r.tripId))?.actualDistanceM).toBe("200000.000000000000000000");
  }
});

test("an approved driver correction can prove a rejection; replay and conflicting key reuse are safe", async () => {
  const r = await report(),
    evidence = r.currentRevision.fields.evidenceIds;
  await decide(r.tripId);
  const proposal = await correct(r.tripId, { cargoMassKg: "21000" }, owner, evidence),
    detail = await service.getProposal(dispatcher, r.tripId, proposal.data.id);
  instant += 1000;
  const decision = await decideProposal(
    deputy,
    r.tripId,
    proposal.data.id,
    newId(),
    detail.version,
    {
      decision: "approve",
      reviewedRevisionId: detail.data.revisionId,
      reason: "Fictional corrected facts prove rejection",
    },
  );
  expect(decision.data.outcome).toBe("rejected");
  expect((await credit(r.tripId))?.credited).toBe(false);
  const trip = await receive(heldPayload()),
    key = newId(),
    version = (await state(trip.tripId))!.version,
    value = {
      reason: "Fictional exact replay",
      evidenceIds: [],
      actualDistanceM: "150000",
    };
  const original = await service.propose(owner, trip.tripId, key, version, value);
  expect(await service.propose(owner, trip.tripId, key, version, value)).toEqual(original);
  await expect(
    service.propose(owner, trip.tripId, key, version, { ...value, actualDistanceM: "160000" }),
  ).rejects.toMatchObject({ statusCode: 409, publicCode: "IDEMPOTENCY_CONFLICT" });
  expect(
    (await service.getProposal(dispatcher, trip.tripId, original.data.id)).data.correctionRequestId,
  ).toBeNull();
});

test("the driver corrects only unconfirmed telemetry facts and a different reviewer's approval applies them", async () => {
  const p = heldPayload();
  p.snapshot.job.origin.cityId = { available: true, value: "fixture_unlisted_city" };
  p.snapshot.job.cargoId = { available: true, value: "fixture_unlisted_cargo" };
  p.snapshot.trailers.items[0]!.bodyType = { available: true, value: "fixture_unlisted_body" };
  const r = await receive(p),
    view = await privateTrip(owner, r.tripId);
  expect(view.summary.decision).toBe("pending_review");
  const fields = view.correction?.fields ?? [];
  expect(fields.map((f) => f.field).sort()).toEqual(
    ["actualDistanceM", "cargoId", "originCityId", "trailerTypeId"].sort(),
  );
  expect(fields.find((f) => f.field === "cargoId")).toMatchObject({
    reported: null,
    sourceCode: "fixture_unlisted_cargo",
  });
  expect(fields.find((f) => f.field === "actualDistanceM")).toMatchObject({
    reported: "123400",
    reasonCode: "whole_trip_distance_unknown",
  });
  expect(view.correction?.canPropose).toBe(true);
  // Other members never see a pending trip or its correction state.
  await expect(tripsService.detail(await member(), r.tripId)).rejects.toSatisfy(
    refusedFor([403, 404]),
  );
  const before = await state(r.tripId);
  await expect(
    correct(r.tripId, { destinationCityId: ids.get("fixture_north") as string }),
  ).rejects.toMatchObject({ statusCode: 422 });
  await expect(correct(r.tripId, { cargoMassKg: "17000" })).rejects.toMatchObject({
    statusCode: 422,
  });
  expect(await state(r.tripId)).toEqual(before);
  const changes = {
    actualDistanceM: "125000",
    originCityId: ids.get("fixture_north") as string,
    cargoId: ids.get("fixture_crates") as string,
    trailerTypeId: ids.get("fixture_box") as string,
  };
  const proposed = await correct(r.tripId, changes);
  // The previous result stays effective until a different reviewer decides.
  expect(await credit(r.tripId)).toBeUndefined();
  expect((await state(r.tripId))?.decision).toBe("pending_review");
  const pending = await privateTrip(owner, r.tripId);
  expect(pending.pendingProposalId).toBe(proposed.data.id);
  expect(pending.correction?.canPropose).toBe(false);
  const review = await service.review(dispatcher, r.tripId);
  expect(review.data.correctionReview?.proposalAcceptance?.mode).toBe("ordinary");
  const [events] = await control.execute<RowDataPacket[]>(
    "SELECT COUNT(*) n FROM outbox_events WHERE type='manual.correction_requested' AND aggregate_id=?",
    [r.tripId],
  );
  expect(Number(events[0]?.n)).toBe(1);
  const { result } = await approve(r.tripId, proposed.data.id);
  expect(result.data.outcome).toBe("accepted");
  expect(await credit(r.tripId)).toMatchObject({
    credited: true,
    factId: result.data.basis.factRevisionId,
    actualDistanceM: "125000.000000000000000000",
  });
  const accepted = await privateTrip(owner, r.tripId);
  expect(accepted.effectiveFacts).toMatchObject({
    actualDistanceM: "125000",
    cargo: { entityId: changes.cargoId },
  });
  // Accepted telemetry is final for the driver.
  expect(accepted.correction?.canPropose ?? false).toBe(false);
  await expect(correct(r.tripId, { actualDistanceM: "126000" })).rejects.toMatchObject({
    statusCode: 409,
  });
});

test("an approved correction with distance and times lifts the incomplete-recording blocker and is credited; a direct accept would confirm the measured distance", async () => {
  const p = payload();
  p.contract.minor = 2;
  p.snapshot.recordingCompleteness = "partial";
  p.snapshot.evidence.reasons = ["game-restart"];
  p.snapshot.evidence.ruleContextComplete = false;
  p.snapshot.hardModeResult = "qualified";
  p.snapshot.accounting = { distance: "partial", fuel: "partial" };
  const r = await receive(p),
    row = await state(r.tripId);
  expect(row).toMatchObject({ decision: "pending_review", recording: "partial" });
  expect(row?.reviewReasons).toContain("recording_not_supported");
  const review = await service.review(dispatcher, r.tripId);
  // Owner decision (VTC-173): the partial recording warns instead of blocking a reviewer's accept.
  expect(review.data.acceptance).toMatchObject({
    mode: "ordinary",
    blockedReasonCodes: [],
    confirmation: { reasonCodes: recordingGaps, creditedDistanceM: "123400" },
  });
  expect(review.data.correctionReview).toMatchObject({
    canReturn: true,
    blockedOnlyByEditable: false,
    clientReasonCodes: ["game-restart"],
  });
  const fields = ((await privateTrip(owner, r.tripId)).correction?.fields ?? []).map(
    (f) => f.field,
  );
  expect(fields).toContain("actualDistanceM");
  const proposed = await correct(r.tripId, {
    actualDistanceM: "130000",
    ...(fields.includes("actualStartAt")
      ? { actualStartAt: new Date(instant - 60000).toISOString() }
      : {}),
    ...(fields.includes("actualCompletedAt") ? { actualCompletedAt: iso() } : {}),
  });
  const { result } = await approve(r.tripId, proposed.data.id);
  expect(result.data.outcome).toBe("accepted");
  expect((await state(r.tripId))?.recording).toBe("partial");
  // The approved correction is credited with the driver's distance, not the measured one.
  expect(await credit(r.tripId)).toMatchObject({
    credited: true,
    actualDistanceM: "130000.000000000000000000",
  });
});

test("a return needs something correctable while a manual report can always be returned", async () => {
  const fail = payload();
  if (fail.snapshot.job.cargoMass.available) fail.snapshot.job.cargoMass.value = 21000;
  const t = await receive(fail);
  expect((await state(t.tripId))?.decision).toBe("rejected");
  expect((await service.review(dispatcher, t.tripId)).data.correctionReview?.canReturn).toBe(false);
  await expect(decide(t.tripId, "return")).rejects.toMatchObject({ statusCode: 409 });
  expect((await decide(t.tripId, "reject")).data.reasonCodes).not.toContain("returned_for_fixes");
  const r = await report();
  const review = await service.review(dispatcher, r.tripId);
  expect(review.data.correctionReview?.canReturn).toBe(true);
  // A return is only a direct rejection.
  await expect(
    service.decide(dispatcher, r.tripId, newId(), review.version, {
      decision: "accept",
      reviewedRevisionId: review.data.trip.manualRevision?.id as string,
      factRevisionId: review.data.factRevisionId,
      proposalId: null,
      reason: "Fictional accept with a return",
      returnForFixes: true,
    }),
  ).rejects.toMatchObject({ statusCode: 422 });
  const returned = await decide(r.tripId, "return");
  expect(returned.data).toMatchObject({ outcome: "rejected", reviewerId: dispatcher.userId });
  expect(returned.data.reasonCodes).toContain("returned_for_fixes");
  // A returned report is revised through the manual flow, not a proposal.
  expect((await privateTrip(owner, r.tripId)).correction?.canPropose ?? false).toBe(false);
});

test("an accepted manual report keeps its result until a different reviewer approves the driver's values", async () => {
  const r = await report(),
    evidence = r.currentRevision.fields.evidenceIds;
  await decide(r.tripId);
  const before = await credit(r.tripId),
    view = await privateTrip(owner, r.tripId);
  expect(view.correction?.canPropose).toBe(true);
  expect(view.correction?.fields.map((f) => f.field)).not.toContain("actualStartAt");
  const proposed = await correct(r.tripId, { actualDistanceM: "150000" }, owner, evidence),
    d = await service.getProposal(dispatcher, r.tripId, proposed.data.id);
  expect(await credit(r.tripId)).toEqual(before);
  expect((await state(r.tripId))?.decision).toBe("accepted");
  // An accepted trip can only decline the proposal; no trip decision replaces it.
  await expect(
    service.proposalDecision(deputy, r.tripId, d.data.id, newId(), d.version, {
      decision: "reject",
      reviewedRevisionId: d.data.revisionId,
      reason: "Fictional rejection of an accepted trip",
      tripDecision: "rejected",
    }),
  ).rejects.toMatchObject({ statusCode: 409 });
  const declined = await decideProposal(deputy, r.tripId, d.data.id, newId(), d.version, {
    decision: "reject",
    reviewedRevisionId: d.data.revisionId,
    reason: "Fictional declined values",
  });
  expect(declined.data.outcome).toBe("accepted");
  expect(await credit(r.tripId)).toEqual(before);
  const second = await resolveDistance(r.tripId, "160000", { evidenceIds: evidence }),
    third = await resolveDistance(r.tripId, "170000", { evidenceIds: evidence });
  expect(third.result.data.basis.factRevisionId).not.toBe(second.result.data.basis.factRevisionId);
  expect((await credit(r.tripId))?.actualDistanceM).toBe("170000.000000000000000000");
  expect((await credit(r.tripId))?.version).toBe((before?.version ?? 0) + 2);
});

test("nobody reviews their own correction or trip in either decision path", async () => {
  const author = await member(["driver", "dispatcher"]),
    r = await receive(heldPayload(), author),
    proposed = await correct(r.tripId, { actualDistanceM: "200000" }, author),
    d = await service.getProposal(dispatcher, r.tripId, proposed.data.id),
    review = await service.review(dispatcher, r.tripId);
  const input = {
    decision: "approve" as const,
    reviewedRevisionId: d.data.revisionId,
    reason: "Fictional self review",
  };
  await expect(
    service.proposalDecision(author, r.tripId, d.data.id, newId(), d.version, input),
  ).rejects.toMatchObject({ statusCode: 403, publicCode: "SELF_REVIEW_FORBIDDEN" });
  await expect(
    service.decide(author, r.tripId, newId(), review.version, {
      decision: "accept",
      reviewedRevisionId: d.data.revisionId,
      factRevisionId: review.data.factRevisionId,
      proposalId: d.data.id,
      reason: "Fictional self review",
    }),
  ).rejects.toMatchObject({ statusCode: 403, publicCode: "SELF_REVIEW_FORBIDDEN" });
  expect((await approve(r.tripId, d.data.id)).result.data.outcome).toBe("accepted");
});

test("a human rejection released before VTC-169 is final for the driver", async () => {
  const r = await report(),
    evidence = r.currentRevision.fields.evidenceIds;
  const rejected = await decide(r.tripId, "reject");
  expect(rejected.data.reasonCodes).not.toContain("returned_for_fixes");
  expect((await privateTrip(owner, r.tripId)).correction?.canPropose ?? false).toBe(false);
  await expect(
    correct(r.tripId, { actualDistanceM: "1000" }, owner, evidence),
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(await unit.run((tx) => service.fixAllowedInTransaction(tx, r.tripId))).toBe(false);
  const returned = await report();
  await decide(returned.tripId, "return");
  expect(await unit.run((tx) => service.fixAllowedInTransaction(tx, returned.tripId))).toBe(true);
});

test("correction screenshots are cited once, refused unless ready and owned, readable by staff and retained", async () => {
  const r = await receive(heldPayload()),
    ready = await screenshot(),
    processing = await screenshot(owner, "processing"),
    deleting = await screenshot(owner, "deleting"),
    foreign = await screenshot(await member()),
    distance = { actualDistanceM: "200000" },
    time = instant;
  await expect(correct(r.tripId, distance, owner, [processing])).rejects.toMatchObject({
    statusCode: 409,
  });
  await expect(correct(r.tripId, distance, owner, [foreign])).rejects.toMatchObject({
    statusCode: 404,
  });
  await expect(correct(r.tripId, distance, owner, [ready, ready])).rejects.toMatchObject({
    statusCode: 422,
  });
  await expect(correct(r.tripId, distance, owner, [deleting])).rejects.toMatchObject({
    statusCode: 503,
    publicCode: "EVIDENCE_TRANSITION",
  });
  const proposed = await correct(r.tripId, distance, owner, [ready]);
  const [rows] = await control.execute<RowDataPacket[]>(
    "SELECT (SELECT COUNT(*) FROM manual_correction_submissions WHERE trip_id=?) s, (SELECT COUNT(*) FROM manual_correction_evidence WHERE trip_id=?) e",
    [r.tripId, r.tripId],
  );
  expect([Number(rows[0]?.s), Number(rows[0]?.e)]).toEqual([1, 1]);
  const detail = await service.getProposal(dispatcher, r.tripId, proposed.data.id);
  expect(detail.data.evidence.map((e) => e.id)).toEqual([ready]);
  expect((await manual.metadata(dispatcher, ready)).id).toBe(ready);
  expect((await manual.metadata(owner, ready)).id).toBe(ready);
  await expect(manual.metadata(await member(), ready)).rejects.toMatchObject({ statusCode: 404 });
  try {
    instant += 400 * 86400000;
    // A pending correction protects the screenshot it cites.
    expect(await manual.reserveExpiry(ready)).toBe(false);
  } finally {
    instant = time;
  }
});

test("safe effective facts retain derived manual confirmation, exact zero and planned separation without company disclosure", async () => {
  const r = await report();
  await decide(r.tripId);
  const ordinary = await member();
  const company = await tripsService.detail(ordinary, r.tripId);
  expect(company.view).toBe("summary");
  expect(company).not.toHaveProperty("effectiveFacts");
  expect(company).not.toHaveProperty("evidence");
  expect(company).not.toHaveProperty("decisions");
  const proposed = await service.propose(
    owner,
    r.tripId,
    newId(),
    (await state(r.tripId))!.version,
    {
      reason: "Synthetic exact distance correction",
      evidenceIds: r.currentRevision.fields.evidenceIds,
      actualDistanceM: "0",
    },
  );
  const p = await service.getProposal(deputy, r.tripId, proposed.data.id);
  await service.proposalDecision(deputy, r.tripId, p.data.id, newId(), p.version, {
    decision: "approve",
    reviewedRevisionId: p.data.revisionId,
    reason: "Synthetic verified zero",
  });
  const privateView = await tripsService.detail(owner, r.tripId);
  if (privateView.view !== "private") throw Error("EXPECTED_PRIVATE_TRIP");
  expect(privateView.summary.reportingBasis).toBe("manual_confirmation");
  expect(privateView.summary.reportingAt).toBe(iso());
  expect(privateView.effectiveFacts).toMatchObject({
    provider: "manual",
    actualDistanceM: "0",
    plannedDistanceM: null,
    actualStartAt: null,
    actualCompletedAt: null,
  });
  expect(privateView.effectiveFacts?.factRevisionId).not.toBe(privateView.manualRevision?.id);
  expect(privateView.effectiveFacts?.cargo?.entityId).toBe(ids.get("fixture_crates"));
  await expect(tripsService.detail(ordinary, r.tripId)).rejects.toMatchObject({ statusCode: 404 });
});

test("production candidate reads revalidate assessment-only versions without mutating sources searches or credits and fail closed on changed evidence", async () => {
  const who = await member(),
    composed = composedModules();
  if (
    !composed.trips ||
    !composed.manualReports ||
    !composed.reconciliation ||
    !composed.qualifications ||
    !composed.tripDecisions ||
    !composed.catalogs
  )
    throw Error("SYNTHETIC_COMPOSITION_MISSING");
  const target = composed.trips,
    recon = composed.reconciliation,
    p = payload(),
    decisions = composed.tripDecisions;
  const put = (p: Telemetry, target: Trips) =>
    retryTransaction(unit, (tx) =>
      target.storeInTransaction(tx, "ets2telemetry", p, {
        ownerUserId: who.userId,
        connection: { state: "unknown", referenceId: null },
      }),
    );
  const source = await put(p, target);
  const submitted = await report(who, composed.manualReports);
  for (let n = 0; n < 5; n++) {
    await runPass(composed.jobsQueue, new AbortController().signal);
    const search = await unit.run((tx) =>
      unit
        .client(tx)
        .select()
        .from(reconciliationSearches)
        .where(eq(reconciliationSearches.tripId, source.tripId)),
    );
    if (search[0]?.finished) break;
  }
  const stored = await unit.run(async (tx) =>
    (
      await unit
        .client(tx)
        .select()
        .from(reconciliationCandidates)
        .where(eq(reconciliationCandidates.active, true))
    ).find(
      (c) =>
        [c.primaryTripId, c.secondaryTripId].includes(source.tripId) &&
        [c.primaryTripId, c.secondaryTripId].includes(submitted.tripId),
    ),
  );
  if (!stored) throw Error("SYNTHETIC_CANDIDATE_MISSING");
  const review = await decisions.review(dispatcher, submitted.tripId);
  await decisions.decide(dispatcher, submitted.tripId, newId(), review.version, {
    decision: "accept",
    reviewedRevisionId: review.data.trip.manualRevision?.id ?? review.data.factRevisionId,
    factRevisionId: review.data.factRevisionId,
    proposalId: null,
    reason: "Fictional assessment of unchanged manual source facts",
  });
  const assessedManual = await state(submitted.tripId);
  expect(assessedManual?.version).toBeGreaterThan(
    submitted.tripId === stored.primaryTripId ? stored.primaryVersion : stored.secondaryVersion,
  );
  const refreshed = (await recon.list(director, { limit: 100 })).items.find(
    (c) =>
      [c.primaryTripId, c.secondaryTripId].includes(source.tripId) &&
      [c.primaryTripId, c.secondaryTripId].includes(submitted.tripId),
  );
  if (!refreshed) throw Error("SYNTHETIC_CANDIDATE_MISSING");
  expect(refreshed.id).not.toBe(stored.id);
  // Simulate an older producer so Legacy still proves its read-only exact evidence fallback.
  await unit.run((tx) =>
    unit
      .client(tx)
      .update(trips)
      .set({ version: (assessedManual?.version ?? 0) + 1 })
      .where(eq(trips.id, submitted.tripId)),
  );
  const current = await state(source.tripId),
    beforeCredit = await credit(source.tripId);
  expect(current?.decision).toBe("accepted");
  const beforeSearch = await unit.run((tx) =>
    unit.client(tx).select().from(reconciliationSearches),
  );
  const candidate = (await recon.list(director, { limit: 100 })).items.find(
    (c) => c.id === refreshed.id,
  );
  expect(candidate).toMatchObject({ confidence: "review_required" });
  expect(candidate?.reasonCodes).toContain("manual_actual_time_unknown");
  expect(candidate?.reasonCodes).toContain("confirmed_facts_require_review");
  expect(await state(source.tripId)).toEqual(current);
  expect(await credit(source.tripId)).toEqual(beforeCredit);
  expect(await unit.run((tx) => unit.client(tx).select().from(reconciliationSearches))).toEqual(
    beforeSearch,
  );
  const replay = await put(p, target);
  expect(replay.tripId).toBe(source.tripId);
  expect(await state(source.tripId)).toEqual(current);
  expect(await credit(source.tripId)).toEqual(beforeCredit);
  const visible = async () =>
    (await recon.list(director, { limit: 100 })).items.some((c) => c.id === refreshed.id);
  const foreign = await member();
  await unit.run((tx) =>
    unit
      .client(tx)
      .update(trips)
      .set({ ownerId: foreign.userId })
      .where(eq(trips.id, source.tripId)),
  );
  expect(await visible()).toBe(false);
  await unit.run((tx) =>
    unit
      .client(tx)
      .update(trips)
      .set({ ownerId: who.userId, game: "ats" })
      .where(eq(trips.id, source.tripId)),
  );
  expect(await visible()).toBe(false);
  await unit.run((tx) =>
    unit.client(tx).update(trips).set({ game: "ets2" }).where(eq(trips.id, source.tripId)),
  );
  const mismatch = createReconciliation(
    unit,
    {
      key: key(),
      rule: { version: 1, startToleranceMs: 1, endToleranceMs: 1, distanceToleranceM: "0" },
    },
    { identity, trips: target, qualifications: composed.qualifications },
  );
  expect(
    (await mismatch.list(director, { limit: 100 })).items.some((c) => c.id === refreshed.id),
  ).toBe(false);
  const incomplete = createReconciliation(unit, recon.config, {
    identity,
    trips: {
      ...target,
      reconciliation: {
        ...target.reconciliation,
        matchingEvidence: async () => ({ facts: [], complete: false }),
      },
    },
    qualifications: composed.qualifications,
  });
  expect(
    (await incomplete.list(director, { limit: 100 })).items.some((c) => c.id === refreshed.id),
  ).toBe(false);
  const priorPointer = current?.currentFactId;
  await unit.run((tx) =>
    unit.client(tx).update(trips).set({ currentFactId: null }).where(eq(trips.id, source.tripId)),
  );
  expect(await visible()).toBe(false);
  await unit.run((tx) =>
    unit
      .client(tx)
      .update(trips)
      .set({ currentFactId: priorPointer })
      .where(eq(trips.id, source.tripId)),
  );
  const third = await put(payload(), target);
  await unit.run((tx) =>
    unit.client(tx).update(trips).set({ aliasOf: third.tripId }).where(eq(trips.id, source.tripId)),
  );
  expect(await visible()).toBe(false);
  await unit.run((tx) =>
    unit.client(tx).update(trips).set({ aliasOf: null }).where(eq(trips.id, source.tripId)),
  );
  const correction = structuredClone(p);
  correction.eventId = newId();
  correction.revision++;
  correction.type = "trip.corrected";
  const sourceOnly = createTrips(
    unit,
    { cursorKey: key() },
    { identity: composed.identity, catalogs: composed.catalogs },
  );
  await put(correction, sourceOnly);
  expect(await visible()).toBe(false);
  expect(await credit(source.tripId)).toEqual(beforeCredit);
});

test("Dispatch restores exact duplicate snapshots across off-mode staff decisions and a paged historical repair", async () => {
  const off = composedModules();
  if (
    !off.trips ||
    !off.manualReports ||
    !off.tripDecisions ||
    !off.reconciliation ||
    !off.qualifications
  )
    throw Error("SYNTHETIC_COMPOSITION_MISSING");
  const who = await member();
  const decision = off.tripDecisions;
  const legacy = off.reconciliation;
  const staged = createReconciliation(
    unit,
    { ...legacy.config, dispatchReviewStage3Enabled: true },
    {
      identity,
      trips: off.trips,
      manual: off.manualReports,
      qualifications: off.qualifications,
    },
    now,
  );
  const source = await retryTransaction(
    unit,
    (tx) =>
      off.trips?.storeInTransaction(tx, "ets2telemetry", payload(), {
        ownerUserId: who.userId,
        connection: { state: "unknown", referenceId: null },
      }) ?? Promise.reject(Error("SYNTHETIC_COMPOSITION_MISSING")),
  );
  const submitted = await report(who, off.manualReports);
  const id = submitted.tripId;
  const pair = (snapshot: S["TripStage3Duplicate"]) =>
    [snapshot.primaryTrip.id, snapshot.secondaryTrip.id].includes(source.tripId) &&
    [snapshot.primaryTrip.id, snapshot.secondaryTrip.id].includes(id);
  const find = async (status?: "dismissed") =>
    (await staged.stage3List(director, { limit: 100, ...(status && { status }) })).items.find(pair);
  const first = await find();
  if (!first) throw Error("SYNTHETIC_CANDIDATE_MISSING");
  const key = newId();
  const dismissedInput = { reason: "Fictional previously dismissed record" };
  const earlier = await staged.dismissCandidate(director, first.id, key, 1, dismissedInput);
  expect((await find("dismissed"))?.id).toBe(first.id);

  const reviewed = await decision.review(dispatcher, id);
  await decision.decide(dispatcher, id, newId(), reviewed.version, {
    decision: "accept",
    proposalId: null,
    reason: "Fictional legacy staff decision",
    factRevisionId: reviewed.data.factRevisionId,
    reviewedRevisionId: submitted.currentRevision.id,
  });
  const next = await find();
  if (!next) throw Error("SYNTHETIC_CANDIDATE_MISSING");
  expect(next.id).not.toBe(first.id);
  expect(next).toMatchObject({ dismissed: false, version: 1 });
  expect(await find("dismissed")).toBeUndefined();
  await expect(staged.dismissCandidate(director, first.id, newId(), 2, null)).rejects.toMatchObject(
    { statusCode: 409, publicCode: "VERSION_CONFLICT" },
  );
  expect(await staged.dismissCandidate(director, first.id, key, 1, dismissedInput)).toEqual(
    earlier,
  );

  // Simulate pre-activation producers advancing both trip versions without the new callback.
  await control.execute("UPDATE trips SET version=version+1 WHERE id IN (?,?)", [
    id,
    source.tripId,
  ]);
  expect(await find()).toBeUndefined();
  const scan = async (verify: boolean) => {
    let cursor: string | undefined,
      processed = 0,
      mismatches = 0;
    do {
      const result = await unit.run((tx) =>
        legacy.repairCandidateVersionsInTransaction(tx, cursor, verify),
      );
      expect(result.processed).toBeLessThanOrEqual(25);
      processed += result.processed;
      mismatches += result.mismatches;
      cursor = result.nextCursor ?? undefined;
    } while (cursor);
    expect(processed).toBeGreaterThan(25);
    return mismatches;
  };
  const [rows] = await control.execute<RowDataPacket[]>(
    "SELECT owner_id, game, rule_hash, primary_trip_id, secondary_trip_id, primary_version, secondary_version FROM reconciliation_candidates WHERE id=?",
    [next.id],
  );
  const selected = rows[0];
  if (!selected) throw Error("SYNTHETIC_CANDIDATE_MISSING");
  await unit.run((tx) =>
    unit
      .client(tx)
      .insert(reconciliationCandidates)
      .values(
        Array.from({ length: 26 }, () => ({
          id: newId(),
          ownerId: next.primaryTrip.owner.id,
          game: next.game,
          ruleHash: selected.rule_hash,
          primaryTripId: next.primaryTrip.id,
          secondaryTripId: next.secondaryTrip.id,
          primaryVersion: selected.primary_version,
          secondaryVersion: selected.secondary_version,
          searchHash: randomBytes(32),
          evidence: { factIds: [newId()] },
          reasons: [],
          active: true,
          createdAt: iso(),
        })),
      ),
  );
  expect(await scan(true)).toBeGreaterThan(0);
  expect(await find()).toBeUndefined();
  await scan(false);
  const recovered = await find();
  expect(recovered?.id).toBeDefined();
  expect(recovered?.id).not.toBe(next.id);
  expect(recovered).toMatchObject({ dismissed: false, version: 1 });
  expect(recovered?.primaryTrip.version).toBe(next.primaryTrip.version + 1);
  expect(recovered?.secondaryTrip.version).toBe(next.secondaryTrip.version + 1);
  expect(await scan(true)).toBe(0);
  await scan(false);
  expect((await find())?.id).toBe(recovered?.id);
}, 60000);

async function queueEntry(actor: Actor, id: string, options: Omit<ListOptions, "cursor"> = {}) {
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const result = await tripsService.list(actor, {
      scope: "review",
      limit: 100,
      ...options,
      ...(cursor ? { cursor } : {}),
    });
    const found = result.items.find((item) => item.id === id);
    if (found) return found;
    if (!result.nextCursor) return undefined;
    cursor = result.nextCursor;
  }
  throw new Error("SYNTHETIC_REVIEW_QUEUE_TOO_LONG");
}
const overweight = () => {
  const p = payload();
  if (p.snapshot.job.cargoMass.available) p.snapshot.job.cargoMass.value = 21000;
  return p;
};
test("scenario 46: a different reviewer accepts an over-mass manual report only with explicit confirmation and is recorded", async () => {
  const r = await report(owner, manual, { cargoMassKg: "21000" }),
    id = r.tripId;
  expect((await state(id))?.decision).toBe("pending_review");
  const review = await service.review(dispatcher, id);
  expect(review.data.canDecide).toBe(true);
  expect(review.data.acceptance).toEqual({ mode: "over_limits", blockedReasonCodes: [] });
  expect(review.data.qualificationCheck).toMatchObject({
    status: "checked",
    basis: "current",
    level: { id: structuralLevels.ets2[0] },
    outcome: "fail",
    reasonCode: null,
  });
  expect(review.data.qualificationCheck.rules[0]).toEqual({
    rule: "cargo_mass",
    result: "fail",
    minKg: null,
    maxKg: "20000",
    observedKg: "21000",
  });
  const before = await state(id);
  for (const flag of [undefined, false])
    await expect(overLimitDecide(id, flag)).rejects.toMatchObject({
      statusCode: 409,
      publicCode: "RESOLUTION_REQUIRED",
    });
  expect(await state(id)).toEqual(before);
  expect(await credit(id)).toBeUndefined();
  expect(await audits(id)).toEqual([]);
  const [untouched] = await control.execute<RowDataPacket[]>(
    "SELECT (SELECT COUNT(*) FROM trip_decisions WHERE trip_id=?) decisions,(SELECT COUNT(*) FROM outbox_events WHERE type='trip.decision_changed' AND aggregate_id=?) events",
    [id, id],
  );
  expect(Number(untouched[0]?.decisions)).toBe(0);
  expect(Number(untouched[0]?.events)).toBe(0);
  const result = await overLimitDecide(id, true);
  expect(result.data).toMatchObject({
    outcome: "accepted",
    acceptedOverLimits: true,
    reviewerId: dispatcher.userId,
    reviewer: {
      id: dispatcher.userId,
      nickname: "Fictional Decision Member",
      formerMember: false,
      roles: ["dispatcher"],
    },
    reasonCodes: ["qualification_cargo_mass", "accepted_over_limits"],
    reason: "Fictional over-limit review",
    reviewedRevisionId: r.currentRevision.id,
  });
  expect(result.data.basis.attributionBasis).toBe("manual_confirmation");
  expect(await audits(id)).toEqual([
    { operation: "report.accepted_over_limits", actor: dispatcher.userId, reason: "staff_review" },
    { operation: "report.reviewed", actor: dispatcher.userId, reason: "staff_review" },
  ]);
  expect(await state(id)).toMatchObject({ decision: "accepted", reviewHold: false });
  expect((await credit(id))?.credited).toBe(true);
  const [events] = await control.execute<RowDataPacket[]>(
    "SELECT COUNT(*) n FROM outbox_events WHERE type='trip.decision_changed' AND aggregate_id=?",
    [id],
  );
  expect(Number(events[0]?.n)).toBe(1);
});
test("HTTP over-limit review, decision, replay and history serialize the strict contract", async () => {
  const r = await report(owner, manual, { cargoMassKg: "21000" }),
    id = r.tripId,
    token = csrfProtection(identity.config).issue({ cookie: directorCookie }, director).token,
    login = await identity.login(`${owner.userId}@example.invalid`, password),
    ownerCookie = login.cookies.map((c) => c.split(";", 1)[0]).join("; "),
    app = await createApp({
      identity,
      trips: tripsService,
      tripDecisions: service,
      checkReadiness: async () => true,
    });
  try {
    const read = await app.inject({
      url: `/api/v1/trips/${id}/review`,
      headers: { cookie: directorCookie },
    });
    expect(read.statusCode).toBe(200);
    const review = read.json().data as S["Review"];
    expect(review.acceptance).toEqual({ mode: "over_limits", blockedReasonCodes: [] });
    expect(review.qualificationCheck.rules[0]).toMatchObject({
      rule: "cargo_mass",
      result: "fail",
      observedKg: "21000",
      maxKg: "20000",
    });
    const commandKey = newId(),
      body = {
        decision: "accept",
        reviewedRevisionId: review.trip.manualRevision?.id,
        factRevisionId: review.factRevisionId,
        proposalId: null,
        reason: "Fictional HTTP over-limit review",
      };
    const post = (payload: object, key = commandKey) =>
      app.inject({
        method: "POST",
        url: `/api/v1/trips/${id}/decisions`,
        headers: {
          cookie: directorCookie,
          origin,
          "content-type": "application/json",
          "x-csrf-token": token,
          "idempotency-key": key,
          "if-match": read.headers.etag as string,
        },
        payload,
      });
    for (const invalid of [
      { ...body, confirmOverLimits: "true" },
      { ...body, decision: "reject", confirmOverLimits: true },
      { ...body, proposalId: newId(), confirmOverLimits: true },
    ])
      expect((await post(invalid, newId())).statusCode).toBe(422);
    // RESOLUTION_REQUIRED is internal; the wire carries the generic public conflict code.
    const missingFlag = await post(body, newId());
    expect(missingFlag.statusCode).toBe(409);
    expect(missingFlag.json().error.code).toBe("STATE_CONFLICT");
    expect(await audits(id)).toEqual([]);
    const accepted = await post({ ...body, confirmOverLimits: true });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().data).toMatchObject({
      outcome: "accepted",
      acceptedOverLimits: true,
      reviewerId: director.userId,
      reviewer: {
        id: director.userId,
        nickname: "Fictional Decision Director",
        formerMember: false,
      },
      reasonCodes: ["qualification_cargo_mass", "accepted_over_limits"],
    });
    const replay = await post({ ...body, confirmOverLimits: true });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().data).toEqual(accepted.json().data);
    expect(replay.headers.etag).toBe(accepted.headers.etag);
    const changedFlag = await post(body);
    expect(changedFlag.statusCode).toBe(409);
    expect(changedFlag.json().error.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(await audits(id)).toEqual([
      { operation: "report.accepted_over_limits", actor: director.userId, reason: "staff_review" },
      { operation: "report.reviewed", actor: director.userId, reason: "staff_review" },
    ]);
    const detail = await app.inject({
      url: `/api/v1/trips/${id}`,
      headers: { cookie: ownerCookie },
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().data.decisions).toEqual([accepted.json().data]);
    const queue = await app.inject({
      url: "/api/v1/trips?scope=review&hold=true&order=asc&limit=5",
      headers: { cookie: directorCookie },
    });
    expect(queue.statusCode).toBe(200);
    for (const item of queue.json().data.items) expect(item.review.hold).toBe(true);
    const company = await app.inject({
      url: "/api/v1/trips?order=asc",
      headers: { cookie: directorCookie },
    });
    expect(company.statusCode).toBe(200);
    for (const query of ["scope=company&hold=true", "scope=review&hold=maybe", "order=ascending"])
      expect(
        (await app.inject({ url: `/api/v1/trips?${query}`, headers: { cookie: directorCookie } }))
          .statusCode,
      ).toBe(422);
  } finally {
    await app.close();
  }
});
test("an absent or false flag keeps the existing receipt fingerprint; a stale flag on an ordinary pass is refused", async () => {
  const r = await report(),
    review = await service.review(dispatcher, r.tripId),
    commandKey = newId(),
    body = {
      decision: "accept" as const,
      reviewedRevisionId: r.currentRevision.id,
      factRevisionId: review.data.factRevisionId,
      proposalId: null,
      reason: "Fictional ordinary review",
    };
  expect(review.data.acceptance).toEqual({ mode: "ordinary", blockedReasonCodes: [] });
  const first = await service.decide(dispatcher, r.tripId, commandKey, review.version, body);
  expect(first.data).toMatchObject({
    acceptedOverLimits: false,
    reasonCodes: ["supported_rules_passed"],
    reviewer: { id: dispatcher.userId },
  });
  expect(
    await service.decide(dispatcher, r.tripId, commandKey, review.version, {
      ...body,
      confirmOverLimits: false,
    }),
  ).toEqual(first);
  await expect(
    service.decide(dispatcher, r.tripId, commandKey, review.version, {
      ...body,
      confirmOverLimits: true,
    }),
  ).rejects.toMatchObject({ statusCode: 409, publicCode: "IDEMPOTENCY_CONFLICT" });
  const [rows] = await control.execute<RowDataPacket[]>(
    "SELECT fingerprint FROM trip_decision_commands WHERE actor_id=? AND `key`=?",
    [dispatcher.userId, commandKey],
  );
  const expected = createHmac("sha256", Buffer.from(service.config.key, "hex"))
    .update("trip-decisions/command/v1\0")
    .update(canonicalJson({ id: r.tripId, version: review.version, value: body }))
    .digest();
  expect(Buffer.from(rows[0]?.fingerprint).equals(expected)).toBe(true);
  expect((await audits(r.tripId)).map((a) => a.operation)).toEqual(["report.reviewed"]);
  const other = await report();
  await expect(overLimitDecide(other.tripId, true)).rejects.toMatchObject({ statusCode: 409 });
  await expect(
    overLimitDecide(other.tripId, true, dispatcher, newId(), "reject"),
  ).rejects.toMatchObject({ statusCode: 422 });
  expect(await audits(other.tripId)).toEqual([]);
});
test("over-limit replay returns the same marked DTO and reviewer without a second audit or credit", async () => {
  const r = await report(owner, manual, { cargoMassKg: "21000" }),
    review = await service.review(dispatcher, r.tripId),
    commandKey = newId(),
    version = review.version,
    value = {
      decision: "accept" as const,
      reviewedRevisionId: r.currentRevision.id,
      factRevisionId: review.data.factRevisionId,
      proposalId: null,
      reason: "Fictional over-limit review",
    };
  const first = await service.decide(dispatcher, r.tripId, commandKey, version, {
      ...value,
      confirmOverLimits: true,
    }),
    credited = await credit(r.tripId);
  expect(first.data.acceptedOverLimits).toBe(true);
  expect(credited?.credited).toBe(true);
  expect(
    await service.decide(dispatcher, r.tripId, commandKey, version, {
      ...value,
      confirmOverLimits: true,
    }),
  ).toEqual(first);
  await expect(
    service.decide(dispatcher, r.tripId, commandKey, version, value),
  ).rejects.toMatchObject({ statusCode: 409, publicCode: "IDEMPOTENCY_CONFLICT" });
  expect(await credit(r.tripId)).toEqual(credited);
  expect((await audits(r.tripId)).map((a) => a.operation)).toEqual([
    "report.accepted_over_limits",
    "report.reviewed",
  ]);
});
test("telemetry anywhere in the canonical group blocks over-limit acceptance, including auto-rejected telemetry", async () => {
  const t = await receive(overweight());
  expect((await state(t.tripId))?.decision).toBe("rejected");
  expect((await service.review(dispatcher, t.tripId)).data.acceptance).toEqual({
    mode: "unavailable",
    blockedReasonCodes: ["telemetry_source_present"],
  });
  await expect(overLimitDecide(t.tripId, true)).rejects.toMatchObject({ statusCode: 409 });
  expect((await state(t.tripId))?.decision).toBe("rejected");
  const r = await report(owner, manual, { cargoMassKg: "21000" });
  await receive(overweight(), owner, {
    tripId: r.tripId,
    expectedVersion: (await state(r.tripId))?.version as number,
  });
  expect((await state(r.tripId))?.decision).toBe("pending_review");
  const mixed = await service.review(dispatcher, r.tripId);
  expect(mixed.data.acceptance.mode).toBe("unavailable");
  expect(mixed.data.acceptance.blockedReasonCodes).toContain("telemetry_source_present");
  for (const flag of [true, undefined])
    await expect(overLimitDecide(r.tripId, flag)).rejects.toMatchObject({ statusCode: 409 });
  expect(await credit(r.tripId)).toBeUndefined();
  expect(await audits(r.tripId)).toEqual([]);
});
test("matching late telemetry confirming the breach holds the override; only rejection recalculates credit", async () => {
  const r = await report(owner, manual, { cargoMassKg: "21000" }),
    accepted = await overLimitDecide(r.tripId, true),
    before = await credit(r.tripId);
  expect(before?.credited).toBe(true);
  instant += 1000;
  await receive(overweight(), owner, {
    tripId: r.tripId,
    expectedVersion: (await state(r.tripId))?.version as number,
  });
  const held = await state(r.tripId);
  expect(held).toMatchObject({ decision: "accepted", reviewHold: true, correctionPending: true });
  expect(held?.reviewReasons).toContain("confirmed_facts_require_review");
  expect(await credit(r.tripId)).toEqual(before);
  const review = await service.review(dispatcher, r.tripId);
  expect(review.data.acceptance.mode).toBe("unavailable");
  expect(review.data.acceptance.blockedReasonCodes).toContain("telemetry_source_present");
  for (const flag of [true, undefined])
    await expect(overLimitDecide(r.tripId, flag)).rejects.toMatchObject({ statusCode: 409 });
  expect(await credit(r.tripId)).toEqual(before);
  const rejected = await overLimitDecide(r.tripId, undefined, dispatcher, newId(), "reject");
  expect(rejected.data).toMatchObject({ outcome: "rejected", acceptedOverLimits: false });
  expect((await credit(r.tripId))?.credited).toBe(false);
  const history = await tripsService.detail(owner, r.tripId);
  if (history.view !== "private") throw Error("SYNTHETIC_PRIVATE_VIEW_EXPECTED");
  expect(history.decisions.map((d) => [d.id, d.outcome, d.acceptedOverLimits])).toEqual([
    [rejected.data.id, "rejected", false],
    [accepted.data.id, "accepted", true],
  ]);
  expect(history.decisions[1]?.reviewer?.id).toBe(dispatcher.userId);
});
test("no author can accept their own over-limit report, including the Director and a merged alias author", async () => {
  const own = await report(director, manual, { cargoMassKg: "21000" });
  await expect(overLimitDecide(own.tripId, true, director)).rejects.toMatchObject({
    statusCode: 403,
    publicCode: "SELF_REVIEW_FORBIDDEN",
  });
  const author = await member(["driver", "dispatcher"]),
    manualTrip = await report(author, manual, { cargoMassKg: "21000" }),
    primary = await receive(payload(), author),
    a = await state(primary.tripId),
    b = await state(manualTrip.tripId);
  await reconciliation.merge(director, newId(), {
    primaryTripId: primary.tripId,
    secondaryTripId: manualTrip.tripId,
    primaryVersion: a?.version as number,
    secondaryVersion: b?.version as number,
    reason: "Fictional over-limit alias authorship proof",
  });
  expect((await service.review(author, primary.tripId)).data.canDecide).toBe(false);
  await expect(overLimitDecide(primary.tripId, true, author)).rejects.toMatchObject({
    statusCode: 403,
    publicCode: "SELF_REVIEW_FORBIDDEN",
  });
  expect(await audits(own.tripId)).toEqual([]);
});
test("missing facts beside a proven breach make over-limit acceptance unavailable", async () => {
  const r = await report(owner, manual, {
    cargoMassKg: "21000",
    origin: {
      status: "unresolved",
      label: "Fictional unlisted city",
      reasonCode: "not_listed",
      locale: "en",
      context: null,
    },
  });
  expect((await service.review(dispatcher, r.tripId)).data.acceptance).toEqual({
    mode: "unavailable",
    blockedReasonCodes: ["origin_unknown"],
  });
  for (const flag of [true, undefined])
    await expect(overLimitDecide(r.tripId, flag)).rejects.toMatchObject({ statusCode: 409 });
  expect(await credit(r.tripId)).toBeUndefined();
});
test("restrictive level limits list every exceeded limit, block overrides for unknown rules and exempt event trips", async () => {
  const time = instant;
  // A far-future window keeps these trips out of every other test's lookups.
  instant = Date.parse("2029-06-01T12:00:00.000Z");
  try {
    await configureFirstLevel({
      massMaxKg: "20000",
      trailers: { mode: "selected", typeIds: [ids.get("fixture_flatbed") as string] },
      adr: { mode: "selected", classes: ["2"] },
    });
    const who = await member();
    const all = await report(who, manual, { cargoMassKg: "21000", cargo: "fixture_hazard" }),
      review = await service.review(dispatcher, all.tripId);
    expect(review.data.acceptance).toEqual({ mode: "over_limits", blockedReasonCodes: [] });
    expect(review.data.qualificationCheck).toMatchObject({
      status: "checked",
      basis: "current",
      level: { id: structuralLevels.ets2[0] },
      outcome: "fail",
    });
    const rules = review.data.qualificationCheck.rules;
    expect(rules.map((r) => [r.rule, r.result])).toEqual([
      ["cargo_mass", "fail"],
      ["distance", "pass"],
      ["trailer_types", "fail"],
      ["adr", "fail"],
      ["hard_mode", "pass"],
    ]);
    const trailers = rules.find((r) => r.rule === "trailer_types");
    expect(trailers?.rule === "trailer_types" && trailers.observed.map((x) => x.entityId)).toEqual([
      ids.get("fixture_box"),
    ]);
    expect(rules.find((r) => r.rule === "adr")).toMatchObject({ observed: "3" });
    expect((await overLimitDecide(all.tripId, true)).data.reasonCodes).toEqual([
      "qualification_adr",
      "qualification_cargo_mass",
      "qualification_trailer",
      "accepted_over_limits",
    ]);
    // A listed non-hazardous cargo passes the ADR rule beside the mass breach.
    const nonHazardous = await report(who, manual, {
      cargoMassKg: "21000",
      trailerType: "fixture_flatbed",
    });
    expect((await service.review(dispatcher, nonHazardous.tripId)).data.acceptance).toEqual({
      mode: "over_limits",
      blockedReasonCodes: [],
    });
    // An unlisted cargo leaves the ADR class unknown and blocks the override.
    const unknown = await report(who, manual, {
      cargoMassKg: "21000",
      trailerType: "fixture_flatbed",
      cargo: {
        status: "unresolved",
        label: "Fictional unlisted cargo",
        reasonCode: "not_listed",
        locale: "en",
        context: null,
      },
    });
    expect((await service.review(dispatcher, unknown.tripId)).data.acceptance).toEqual({
      mode: "unavailable",
      blockedReasonCodes: ["cargo_unknown", "qualification_unknown"],
    });
    await expect(overLimitDecide(unknown.tripId, true)).rejects.toMatchObject({ statusCode: 409 });
    const eventInput: S["EventInput"] = {
      title: "Fictional over-limit event",
      description: "Fictional heavy convoy",
      game: "ets2",
      server: "Synthetic",
      organizer: "Fictional company",
      route: "Synthetic route",
      meetingLocation: "Synthetic place",
      meetingAt: new Date(instant + 1800000).toISOString(),
      startsAt: new Date(instant + 3600000).toISOString(),
      endsAt: null,
      visibility: "members",
      originCityId: null,
      destinationCityId: null,
      prescribedCargoId: null,
      prescribedMassKg: null,
      prescribedTrailerTypeId: null,
    };
    const eventId = (await events.create(director, newId(), eventInput)).data.event.id;
    await events.respond(who, eventId, newId(), 1, { response: "participating" });
    instant += 3600000;
    await events.setAttendance(director, eventId, newId(), 1, {
      members: [{ memberId: who.userId, attendance: "attended", note: null }],
    });
    // A confirmed company event trip is credited without the level limits, whatever it breaks.
    const exempt = await report(who, manual, {
      cargoMassKg: "21000",
      cargo: "fixture_hazard",
      eventId,
    });
    expect((await state(exempt.tripId))?.decision).toBe("pending_review");
    const exemptReview = await service.review(dispatcher, exempt.tripId);
    expect(exemptReview.data.acceptance).toEqual({ mode: "ordinary", blockedReasonCodes: [] });
    expect(exemptReview.data.qualificationCheck).toMatchObject({
      status: "event_exempt",
      outcome: null,
      rules: [],
    });
    await expect(overLimitDecide(exempt.tripId, true)).rejects.toMatchObject({ statusCode: 409 });
    const ordinary = await overLimitDecide(exempt.tripId, undefined);
    expect(ordinary.data).toMatchObject({ outcome: "accepted", acceptedOverLimits: false });
    expect(ordinary.data.reasonCodes).not.toContain("accepted_over_limits");
    expect(ordinary.data.basis.eventId).toBe(eventId);
    expect((await audits(exempt.tripId)).map((a) => a.operation)).toEqual(["report.reviewed"]);
    expect((await credit(exempt.tripId))?.credited).toBe(true);
  } finally {
    await configureFirstLevel({ massMaxKg: "20000" });
    instant = time;
  }
});
test("private trip history names staff reviewers and leaves system decisions unattributed", async () => {
  const t = await receive(),
    system = await tripsService.detail(owner, t.tripId);
  if (system.view !== "private") throw Error("SYNTHETIC_PRIVATE_VIEW_EXPECTED");
  expect(system.decisions).toHaveLength(1);
  expect(system.decisions[0]).toMatchObject({
    outcome: "accepted",
    reviewerId: null,
    reviewer: null,
    acceptedOverLimits: false,
  });
  const r = await report(),
    decided = await decide(r.tripId),
    staffView = await tripsService.detail(owner, r.tripId);
  if (staffView.view !== "private") throw Error("SYNTHETIC_PRIVATE_VIEW_EXPECTED");
  expect(decided.data).toMatchObject({
    acceptedOverLimits: false,
    reviewer: {
      id: dispatcher.userId,
      nickname: "Fictional Decision Member",
      formerMember: false,
      roles: ["dispatcher"],
    },
  });
  expect(staffView.decisions).toEqual([decided.data]);
});
test("review queue items carry hold, reasons, queue time and the current manual revision", async () => {
  const r = await report(owner, manual, { cargoMassKg: "21000" }),
    t = await receive(payload("closed-partial")),
    manualRow = await state(r.tripId),
    telemetryRow = await state(t.tripId);
  expect(manualRow?.reviewHold).toBe(true);
  expect(telemetryRow?.reviewHold).toBe(true);
  expect((await queueEntry(dispatcher, r.tripId, { hold: true, order: "asc" }))?.review).toEqual({
    hold: true,
    reasonCodes: manualRow?.reviewReasons,
    createdAt: manualRow?.createdAt,
    manualRevision: { number: 1, submittedAt: r.currentRevision.submittedAt },
  });
  expect((await queueEntry(dispatcher, t.tripId, { hold: true }))?.review).toMatchObject({
    hold: true,
    manualRevision: null,
  });
  expect(await queueEntry(dispatcher, r.tripId, { hold: false })).toBeUndefined();
  // Evidence being deleted must not fail the queue page: it reads only revision summaries.
  const evidenceIds = r.currentRevision.fields.evidenceIds;
  await control.query("UPDATE manual_evidence SET state='deleting' WHERE id IN (?)", [evidenceIds]);
  try {
    expect(
      (await queueEntry(dispatcher, r.tripId, { hold: true }))?.review?.manualRevision,
    ).toEqual({
      number: 1,
      submittedAt: r.currentRevision.submittedAt,
    });
  } finally {
    await control.query("UPDATE manual_evidence SET state='ready' WHERE id IN (?)", [evidenceIds]);
  }
  for (const item of (await tripsService.list(owner, { scope: "mine", limit: 5 })).items)
    expect(item).not.toHaveProperty("review");
});
test("concurrent over-limit decisions, member directory reads and reviewer history reads complete without deadlock", async () => {
  for (let n = 0; n < 3; n++) {
    const r = await report(owner, manual, { cargoMassKg: "21000" }),
      review = await service.review(dispatcher, r.tripId);
    const results = await Promise.allSettled([
      service.decide(dispatcher, r.tripId, newId(), review.version, {
        decision: "accept",
        reviewedRevisionId: r.currentRevision.id,
        factRevisionId: review.data.factRevisionId,
        proposalId: null,
        reason: "Fictional concurrent override",
        confirmOverLimits: true,
      }),
      identity.listMembers(director, { limit: 100 }),
      tripsService.detail(deputy, r.tripId),
      tripsService.detail(owner, r.tripId),
    ]);
    expect(results.map((result) => result.status)).toEqual([
      "fulfilled",
      "fulfilled",
      "fulfilled",
      "fulfilled",
    ]);
    const view = await tripsService.detail(owner, r.tripId);
    if (view.view !== "private") throw Error("SYNTHETIC_PRIVATE_VIEW_EXPECTED");
    expect(view.decisions[0]).toMatchObject({
      acceptedOverLimits: true,
      reviewer: { id: dispatcher.userId },
    });
  }
});

const coupled = (first: string, second: string) => {
  const p = payload();
  p.snapshot.trailers.items = [
    {
      index: 0,
      id: { available: true, value: "fixture_unrelated_id" },
      bodyType: { available: true, value: first },
      chainType: { available: true, value: "fixture_single" },
    },
    {
      index: 1,
      id: { available: true, value: "fixture_unrelated_id_2" },
      bodyType: { available: true, value: second },
      chainType: { available: true, value: "fixture_single" },
    },
  ];
  return p;
};
const trailerRule = async (tripId: string) => {
  const check = (await service.review(dispatcher, tripId)).data.qualificationCheck;
  return check.rules.find((r) => r.rule === "trailer_types");
};

test("a coupling and a manual report are checked by the first body type only", async () => {
  const time = instant;
  instant = Date.parse("2029-08-01T12:00:00.000Z");
  try {
    await configureFirstLevel({
      massMaxKg: "20000",
      trailers: { mode: "selected", typeIds: [ids.get("fixture_flatbed") as string] },
    });
    instant += 3600000;
    const who = await member();
    const observed = (rule: Awaited<ReturnType<typeof trailerRule>>) =>
      rule?.rule === "trailer_types" ? rule.observed.map((x) => x.entityId) : null;
    const disallowed = await receive(coupled("fixture_box", "fixture_flatbed"), who);
    const denied = await trailerRule(disallowed.tripId);
    expect(denied).toMatchObject({ result: "fail" });
    expect(observed(denied)).toEqual([ids.get("fixture_box")]);
    const allowed = await receive(coupled("fixture_flatbed", "fixture_box"), who);
    expect(await trailerRule(allowed.tripId)).toMatchObject({ result: "pass" });
    const manualAllowed = await report(who, manual, { trailerType: "fixture_flatbed" });
    expect(await trailerRule(manualAllowed.tripId)).toMatchObject({ result: "pass" });
    const manualDenied = await report(who, manual, { trailerType: "fixture_box" });
    expect(await trailerRule(manualDenied.tripId)).toMatchObject({ result: "fail" });
  } finally {
    await configureFirstLevel({ massMaxKg: "20000" });
    instant = time;
  }
});

test("editing a cargo ADR class leaves the stored snapshot and decision unchanged", async () => {
  const r = await report(owner, manual, { cargo: "fixture_gas" });
  const decided = await decide(r.tripId);
  expect(decided.data).toMatchObject({ outcome: "accepted" });
  const before = await state(r.tripId);
  const readAdr = () =>
    unit.run(
      async (tx) =>
        (
          await unit
            .client(tx)
            .select({ adrClass: tripFacts.adrClass })
            .from(tripFacts)
            .where(eq(tripFacts.canonicalTripId, r.tripId))
        )[0]?.adrClass,
    );
  expect(await readAdr()).toBe("2");
  await unit.run((tx) =>
    unit
      .client(tx)
      .update(catalogCargoes)
      .set({ adrClass: "3" })
      .where(eq(catalogCargoes.id, ids.get("fixture_gas") as string)),
  );
  try {
    expect(await readAdr()).toBe("2");
    expect(await state(r.tripId)).toEqual(before);
    const review = await service.review(dispatcher, r.tripId);
    expect(review.data.qualificationCheck).toMatchObject({ status: "checked", basis: "decision" });
  } finally {
    await unit.run((tx) =>
      unit
        .client(tx)
        .update(catalogCargoes)
        .set({ adrClass: "2" })
        .where(eq(catalogCargoes.id, ids.get("fixture_gas") as string)),
    );
  }
});

test("editing the level's limits after a decision leaves the trip's checked rules, limits and outcomes unchanged", async () => {
  const time = instant;
  instant = Date.parse("2029-09-01T12:00:00.000Z");
  try {
    await configureFirstLevel({
      massMaxKg: "20000",
      distanceMaxM: "100000000",
      trailers: { mode: "selected", typeIds: [ids.get("fixture_flatbed") as string] },
      adr: { mode: "selected", classes: ["2"] },
    });
    instant += 3600000;
    const who = await member();
    const r = await report(who, manual, {
      cargoMassKg: "19000",
      cargo: "fixture_gas",
      trailerType: "fixture_flatbed",
    });
    expect((await decide(r.tripId)).data).toMatchObject({ outcome: "accepted" });
    const views = async () => {
      const detail = await tripsService.detail(who, r.tripId);
      if (detail.view !== "private") throw Error("SYNTHETIC_PRIVATE_VIEW_EXPECTED");
      return {
        author: detail.qualificationCheck,
        reviewer: (await service.review(dispatcher, r.tripId)).data.qualificationCheck,
      };
    };
    const decided = await views();
    expect(decided.author).toMatchObject({ status: "checked", basis: "decision", outcome: "pass" });
    expect(decided.author?.rules.map((rule) => [rule.rule, rule.result])).toEqual([
      ["cargo_mass", "pass"],
      ["distance", "pass"],
      ["trailer_types", "pass"],
      ["adr", "pass"],
      ["hard_mode", "pass"],
    ]);
    expect(decided.author?.rules[0]).toMatchObject({ maxKg: "20000", observedKg: "19000" });
    expect(decided.reviewer).toEqual(decided.author);
    // Tighter mass, distance, trailer and ADR limits would fail every one of these rules now.
    await configureFirstLevel({
      massMaxKg: "10000",
      distanceMaxM: "1000",
      trailers: { mode: "selected", typeIds: [ids.get("fixture_box") as string] },
      adr: { mode: "forbidden", classes: [] },
    });
    expect(await views()).toEqual(decided);
  } finally {
    await configureFirstLevel({ massMaxKg: "20000" });
    instant = time;
  }
});

function returnedTripFixture() {
  return createTripDecisionWorkspace(unit, {
    rejectedGroupMembers: createTripWorkspace(unit).rejectedGroupMembers,
    resubmittableRevisions: manual.workspaceCurrentAuthorRevisionsRelation,
  });
}

test("workspace returns a rejected author revision until resubmission and follows the subsequent rejection", async () => {
  const author = await member();
  const workspace = returnedTripFixture();
  const read = (tx: TxContext) => workspace.workspaceReturnedTripsInTransaction(tx, author.userId);
  const submitted = await report(author);
  // A final rejection leaves the driver nothing to fix (VTC-169).
  await decide((await report(author)).tripId, "reject");
  expect(await unit.run(read)).toEqual({ count: 0, items: [] });
  const rejected = await decide(submitted.tripId, "return");
  expect(await unit.run(read)).toEqual({
    count: 1,
    items: [{ tripId: submitted.tripId, latestReturnReason: rejected.data.reason }],
  });

  const fields = submitted.currentRevision.fields;
  if (!("origin" in fields)) throw new Error("SYNTHETIC_MANUAL_V2_REQUIRED");
  const resubmitted = await manual.reviseReport(author, submitted.id, newId(), submitted.version, {
    fields: { ...fields, ...manualReferenceDates, actualDistanceM: "124000" },
    expectedTripVersion: rejected.version,
  });
  expect((await state(submitted.tripId))?.decision).toBe("pending_review");
  expect(await unit.run(read)).toEqual({ count: 0, items: [] });

  const review = await service.review(dispatcher, submitted.tripId);
  await service.decide(dispatcher, submitted.tripId, newId(), review.version, {
    decision: "reject",
    reviewedRevisionId: resubmitted.currentRevision.id,
    factRevisionId: review.data.factRevisionId,
    proposalId: null,
    reason: "Fictional updated author feedback",
    returnForFixes: true,
  });
  expect(await unit.run(read)).toEqual({
    count: 1,
    items: [{ tripId: submitted.tripId, latestReturnReason: "Fictional updated author feedback" }],
  });
});

test("workspace stops asking to fix a returned trip while its driver's correction is under review", async () => {
  const workspace = returnedTripFixture();
  const read = (tx: TxContext) => workspace.workspaceReturnedTripsInTransaction(tx, owner.userId);
  const before = (await unit.run(read)).count;
  const r = await receive(heldPayload());
  const returnWith = async (proposalId: string, reason: string) => {
    const detail = await service.getProposal(dispatcher, r.tripId, proposalId);
    await decideProposal(deputy, r.tripId, proposalId, newId(), detail.version, {
      decision: "reject",
      reviewedRevisionId: detail.data.revisionId,
      reason,
      tripDecision: "returned_for_fixes",
    });
  };
  const first = await correct(r.tripId, { actualDistanceM: "200000" });
  await returnWith(first.data.id, "Fictional distance still unproven");
  const returned = await unit.run(read);
  expect(returned.count).toBe(before + 1);
  expect(returned.items).toContainEqual({
    tripId: r.tripId,
    latestReturnReason: "Fictional distance still unproven",
  });
  // The pending correction answers the return; a decline with another return asks again.
  const second = await correct(r.tripId, { actualDistanceM: "210000" });
  const pending = await unit.run(read);
  expect(pending.count).toBe(before);
  expect(pending.items.map((item) => item.tripId)).not.toContain(r.tripId);
  await returnWith(second.data.id, "Fictional odometer still unreadable");
  expect((await unit.run(read)).count).toBe(before + 1);
});

test("workspace ignores alias and proposal decisions but accepts an explicit root review of an alias-held revision", async () => {
  const author = await member();
  const workspace = returnedTripFixture();
  const read = (tx: TxContext) => workspace.workspaceReturnedTripsInTransaction(tx, author.userId);
  const primary = await receive(overweight(), author);
  const telemetryOnly = await receive(overweight(), author);
  await decide(telemetryOnly.tripId, "reject");
  const attached = await report(author);
  const rejected = await decide(attached.tripId, "return");
  const sourceFact = (await state(primary.tripId))?.currentFactId;
  const manualFact = (await state(attached.tripId))?.currentFactId;
  if (!sourceFact || !manualFact) throw new Error("SYNTHETIC_TRIP_FACT_REQUIRED");
  expect(await unit.run(read)).toEqual({
    count: 1,
    items: [{ tripId: attached.tripId, latestReturnReason: rejected.data.reason }],
  });

  const tripVersion = async (tripId: string) => {
    const current = await state(tripId);
    if (!current) throw new Error("SYNTHETIC_TRIP_REQUIRED");
    return current.version;
  };
  const merge = async (secondaryTripId: string) => {
    await reconciliation.merge(director, newId(), {
      primaryTripId: primary.tripId,
      secondaryTripId,
      primaryVersion: await tripVersion(primary.tripId),
      secondaryVersion: await tripVersion(secondaryTripId),
      reason: "Fictional reconciliation",
    });
  };
  await merge(attached.tripId);
  instant += 1000;
  const unrelated = await report(author);
  await merge(unrelated.tripId);
  expect((await state(primary.tripId))?.decision).toBe("rejected");
  expect(await unit.run(read)).toEqual({ count: 0, items: [] });

  // A group with a manual report is corrected through the report; an old request is declined.
  const proposal = await legacyRequest(primary.tripId, "Fictional proposed amendment");
  const detail = await service.getProposal(dispatcher, primary.tripId, proposal.proposalId);
  await decideProposal(deputy, primary.tripId, proposal.proposalId, newId(), detail.version, {
    decision: "reject",
    reviewedRevisionId: detail.data.revisionId,
    reason: "Fictional private proposal feedback",
  });
  expect(await unit.run(read)).toEqual({ count: 0, items: [] });

  const review = await service.review(dispatcher, primary.tripId);
  await service.decide(dispatcher, primary.tripId, newId(), review.version, {
    decision: "reject",
    reviewedRevisionId: attached.currentRevision.id,
    factRevisionId: manualFact,
    proposalId: null,
    reason: "Fictional canonical author feedback",
    returnForFixes: true,
  });
  // A reconciliation can project another fact and hold review without superseding the rejection.
  await unit.run((tx) =>
    unit
      .client(tx)
      .update(trips)
      .set({ currentFactId: sourceFact, reviewHold: true, correctionPending: true })
      .where(eq(trips.id, primary.tripId)),
  );
  expect(await unit.run(read)).toEqual({
    count: 1,
    items: [{ tripId: primary.tripId, latestReturnReason: "Fictional canonical author feedback" }],
  });
});

test("workspace uses the latest root sequence before filtering and counts before the five-item preview", async () => {
  const author = await member();
  const workspace = returnedTripFixture();
  const read = (tx: TxContext) => workspace.workspaceReturnedTripsInTransaction(tx, author.userId);
  const decided: {
    decisionId: string;
    decidedAt: string;
    item: { tripId: string; latestReturnReason: string | null };
  }[] = [];
  const savedTime = instant;
  try {
    for (let index = 0; index < 6; index++) {
      if (index === 5) instant += 1000;
      const r = await report(author);
      const { data } = await decide(r.tripId, "return");
      decided.push({
        decisionId: data.id,
        decidedAt: data.decidedAt,
        item: { tripId: r.tripId, latestReturnReason: data.reason },
      });
    }
  } finally {
    instant = savedTime;
  }
  decided.sort(
    (a, b) => b.decidedAt.localeCompare(a.decidedAt) || b.item.tripId.localeCompare(a.item.tripId),
  );
  const ordered = decided.map(({ item }) => item);
  expect(await unit.run(read)).toEqual({ count: 6, items: ordered.slice(0, 5) });

  const newest = decided[0];
  const oldest = decided.at(-1);
  if (!newest || !oldest) throw new Error("SYNTHETIC_ROOT_DECISION_REQUIRED");
  const [previous] = await unit.run((tx) =>
    unit.client(tx).select().from(tripDecisions).where(eq(tripDecisions.id, newest.decisionId)),
  );
  if (!previous) throw new Error("SYNTHETIC_ROOT_DECISION_REQUIRED");
  for (const replacement of [
    { actorId: null, reason: null },
    { reviewedRevisionId: newId() },
    { outcome: "accepted" as const },
  ]) {
    await unit.run(async (tx) => {
      const id = newId();
      await unit
        .client(tx)
        .insert(tripDecisions)
        .values({
          ...previous,
          ...replacement,
          id,
          sequence: previous.sequence + 1,
          decidedAt: oldest.decidedAt,
        });
      expect(await read(tx)).toEqual({ count: 5, items: ordered.slice(1) });
      await unit.client(tx).delete(tripDecisions).where(eq(tripDecisions.id, id));
    });
  }

  await unit.run(async (tx) => {
    const id = newId();
    await unit
      .client(tx)
      .insert(tripDecisions)
      .values({
        ...previous,
        id,
        sequence: previous.sequence + 1,
        reason: null,
      });
    expect(await read(tx)).toEqual({
      count: 6,
      items: [{ ...newest.item, latestReturnReason: null }, ...ordered.slice(1, 5)],
    });
    await unit.client(tx).delete(tripDecisions).where(eq(tripDecisions.id, id));
  });
});

test("production workspace HTTP composes real sources with current role, ownership and availability", async () => {
  const composed = composedModules({ key: randomBytes(32).toString("base64url"), origin });
  const { identity: auth, admissions, events, manualReports, tripDecisions } = composed;
  if (!admissions || !events || !manualReports || !tripDecisions)
    throw new Error("SYNTHETIC_COMPOSITION_MISSING");
  const driver = await member(["driver"], "Fictional Workspace Delta");
  const signIn = async (email: string) => {
    const login = await auth.login(email, password);
    const cookie = login.cookies.map((value) => value.split(";", 1)[0]).join("; ");
    return { cookie };
  };
  const driverHeaders = await signIn(`${driver.userId}@example.invalid`);
  const dispatcherHeaders = await signIn(`${dispatcher.userId}@example.invalid`);
  const deputyHeaders = await signIn(`${deputy.userId}@example.invalid`);
  const directorHeaders = await signIn("decisions-director@example.invalid");
  const author = await auth.authenticate(new Headers(driverHeaders));
  const reviewer = await auth.authenticate(new Headers(dispatcherHeaders));
  const admin = await auth.authenticate(new Headers(directorHeaders));
  const app = await createApp({ ...composed, checkReadiness: async () => true });
  const url = "/api/v1/me/workspace-summary";
  const read = async (headers: { cookie: string }) => {
    const response = await app.inject({ url, headers });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    return response.json().data as S["WorkspaceSummary"];
  };
  try {
    const anonymous = await app.inject({ url });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.headers["cache-control"]).toBe("no-store");
    const driverBefore = await read(driverHeaders);
    const dispatcherBefore = await read(dispatcherHeaders);
    const deputyBefore = await read(deputyHeaders);

    const draft = await manualReports.createDraft(author, newId(), { fields: { game: "ets2" } });
    const returned = await report(author, manualReports);
    const pending = await report(author, manualReports, { cargo: "fixture_gas" });
    const review = await tripDecisions.review(reviewer, returned.tripId);
    const latestReturnReason = "Fictional workspace feedback";
    await tripDecisions.decide(reviewer, returned.tripId, newId(), review.version, {
      decision: "reject",
      reviewedRevisionId: returned.currentRevision.id,
      factRevisionId: review.data.factRevisionId,
      proposalId: null,
      reason: latestReturnReason,
      returnForFixes: true,
    });
    expect((await state(pending.tripId))?.reviewHold).toBe(true);

    const now = Date.now();
    const startsAt = new Date(now + 60_000).toISOString();
    const event = (
      await events.create(admin, newId(), {
        title: "Fictional workspace convoy",
        description: "Fictional workspace event description",
        game: "ets2",
        server: "Fictional server",
        organizer: "Fictional company",
        route: "Fictional route",
        meetingLocation: "Fictional meeting place",
        meetingAt: new Date(now).toISOString(),
        startsAt,
        endsAt: null,
        visibility: "members",
        originCityId: null,
        destinationCityId: null,
        prescribedCargoId: null,
        prescribedMassKg: null,
        prescribedTrailerTypeId: null,
      })
    ).data.event;

    const apply = async (nickname: string) => {
      const email = `${newId()}@example.invalid`;
      await admissions.submit(`pre:${newId()}`, newId(), {
        nickname,
        email,
        games: ["ets2"],
        steamProfileUrl: "https://steamcommunity.com/id/fictional-driver",
      });
      return email;
    };
    const invitationEmail = await apply("Fictional Workspace Delta Applicant");
    const [invitation] = await unit.run((tx) =>
      unit
        .client(tx)
        .select({ id: applications.id, version: applications.version })
        .from(applications)
        .where(eq(applications.openEmail, invitationEmail)),
    );
    if (!invitation) throw new Error("SYNTHETIC_APPLICATION_REQUIRED");
    await admissions.decide(admin, invitation.id, newId(), invitation.version, {
      decision: "approve",
    });
    await apply("Fictional Workspace Pending Applicant");

    const oldest = "2000-01-01T00:00:00.000Z";
    const trip = {
      game: "ets2" as const,
      version: 1,
      outcome: "delivered" as const,
      recording: "complete" as const,
      assessmentPending: false,
      reviewReasons: [],
    };
    await unit.run((tx) =>
      unit
        .client(tx)
        .insert(trips)
        .values([
          {
            ...trip,
            id: newId(),
            ownerId: reviewer.userId,
            decision: "pending_review",
            reviewHold: true,
            createdAt: oldest,
          },
          {
            ...trip,
            id: newId(),
            ownerId: author.userId,
            decision: "accepted",
            reviewHold: false,
            createdAt: new Date(now).toISOString(),
            reportingAt: new Date(now).toISOString(),
          },
        ]),
    );

    expect(await read(driverHeaders)).toEqual({
      computedAt: expect.any(String),
      tripsNeedingFixes: { count: 1, items: [{ tripId: returned.tripId, latestReturnReason }] },
      unfinishedManualDrafts: {
        count: 1,
        items: [{ draftId: draft.id, updatedAt: draft.updatedAt }],
      },
      unansweredUpcomingEvents: {
        count: (driverBefore.unansweredUpcomingEvents?.count ?? 0) + 1,
        items: expect.arrayContaining([{ eventId: event.id, title: event.title, startsAt }]),
      },
    });

    const dispatcherSummary = await read(dispatcherHeaders);
    const omittedAge = Math.floor(
      (Date.parse(dispatcherSummary.computedAt) - Date.parse(oldest)) / 1000,
    );
    expect(dispatcherSummary).toEqual({
      computedAt: expect.any(String),
      tripsNeedingFixes: { count: 0, items: [] },
      reviewQueue: {
        count: (dispatcherBefore.reviewQueue?.count ?? 0) + 1,
        oldestAgeSeconds: expect.any(Number),
      },
    });
    expect(dispatcherSummary.reviewQueue?.oldestAgeSeconds).toBeLessThan(omittedAge);
    const deputySummary = await read(deputyHeaders);
    expect(deputySummary).toEqual({
      computedAt: expect.any(String),
      tripsNeedingFixes: { count: 0, items: [] },
      reviewQueue: {
        count: (deputyBefore.reviewQueue?.count ?? 0) + 2,
        oldestAgeSeconds: Math.floor(
          (Date.parse(deputySummary.computedAt) - Date.parse(oldest)) / 1000,
        ),
      },
      newApplicationsCount: (deputyBefore.newApplicationsCount ?? 0) + 1,
    });
    const directorSummary = await read(directorHeaders);
    expect(Object.keys(directorSummary).sort()).toEqual([
      "computedAt",
      "newApplicationsCount",
      "reviewQueue",
      "tripsNeedingFixes",
      "unansweredUpcomingEvents",
      "unfinishedManualDrafts",
    ]);
    expect(directorSummary.newApplicationsCount).toBe(deputySummary.newApplicationsCount);

    const members = await app.inject({
      url: "/api/v1/admin/members?search=Workspace%20Delta",
      headers: directorHeaders,
    });
    expect(members.statusCode).toBe(200);
    expect(members.json().data.statusCounts).toEqual({
      inCompany: 1,
      left: 0,
      droveLast30Days: 1,
      invited: 1,
    });

    const identityOnly = await createApp({
      ...composeIdentity(unit, auth.config),
      checkReadiness: async () => true,
    });
    try {
      const response = await identityOnly.inject({ url, headers: driverHeaders });
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.json().data).toEqual({ computedAt: expect.any(String) });
    } finally {
      await identityOnly.close();
    }

    await auth.logout(author, new Headers(driverHeaders));
    const revoked = await app.inject({ url, headers: driverHeaders });
    expect(revoked.statusCode).toBe(401);
    expect(revoked.headers["cache-control"]).toBe("no-store");
  } finally {
    await app.close();
  }
});

test("Stage 3 Dispatch selectors share authorized counts, exact filters, ordered decisions and direct reason semantics", async () => {
  const on = composedModules(undefined, true);
  const off = composedModules();
  if (!on.trips || !on.manualReports || !on.tripDecisions || !off.tripDecisions)
    throw new Error("SYNTHETIC_COMPOSITION_MISSING");
  const author = await member(),
    viewer = await member(["driver", "dispatcher"]);
  const login = await on.identity.login(`${viewer.userId}@example.invalid`, password);
  const viewerHeaders = { cookie: login.cookies.map((v) => v.split(";", 1)[0]).join("; ") };
  const actor = await on.identity.authenticate(new Headers(viewerHeaders));
  const offLogin = await off.identity.login(`${viewer.userId}@example.invalid`, password);
  const offHeaders = { cookie: offLogin.cookies.map((v) => v.split(";", 1)[0]).join("; ") };
  const app = await createApp({ ...on, checkReadiness: async () => true });
  const offApp = await createApp({ ...off, checkReadiness: async () => true });
  const waitingUrl = `/api/v1/trips?scope=review&view=stage3&ownerId=${author.userId}`;
  const get = async (url: string) => {
    const response = await app.inject({ url, headers: viewerHeaders });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    return response.json().data;
  };
  try {
    const first = await report(author, on.manualReports);
    const second = await report(author, on.manualReports);
    await report(actor, on.manualReports);
    const waiting: S["TripStage3ReviewList"] = await get(`${waitingUrl}&limit=1&source=manual`);
    expect(waiting.total).toBe(2);
    expect(waiting.items[0]?.state).toBe("waiting");
    expect(waiting.nextCursor).not.toBeNull();
    const after: S["TripStage3ReviewList"] = await get(
      `${waitingUrl}&limit=1&source=manual&cursor=${waiting.nextCursor}`,
    );
    expect([waiting.items[0]?.trip.id, after.items[0]?.trip.id].sort()).toEqual(
      [first.tripId, second.tripId].sort(),
    );
    const code = (waiting.items[0]?.reasonCodes ?? [])[0];
    if (!code) throw new Error("SYNTHETIC_REVIEW_REASON_MISSING");
    expect((await get(`${waitingUrl}&reasonCode=${code}`)).total).toBe(2);
    for (const wrong of [`${code} `, code.toUpperCase(), "код", ` ${code}`])
      expect((await get(`${waitingUrl}&reasonCode=${encodeURIComponent(wrong)}`)).total).toBe(0);
    expect(
      (
        await app.inject({
          url: `${waitingUrl}&limit=1&source=ets2telemetry&cursor=${waiting.nextCursor}`,
          headers: viewerHeaders,
        })
      ).statusCode,
    ).toBe(409);

    const queue = await get("/api/v1/trips/review-summary");
    const workspace: S["WorkspaceStage3Summary"] = await get(
      "/api/v1/me/workspace-summary?view=stage3",
    );
    expect(workspace.reviewQueue).toMatchObject({
      waitingCount: queue.waitingCount,
      duplicateCount: queue.duplicateCount,
    });
    expect(workspace.reviewQueue?.computedAt).toBe(workspace.computedAt);
    expect(workspace).not.toHaveProperty("legacyReviewQueue");
    const legacy = await offApp.inject({
      url: "/api/v1/me/workspace-summary?view=stage3",
      headers: offHeaders,
    });
    expect(legacy.statusCode).toBe(200);
    expect(legacy.json().data).toHaveProperty("legacyReviewQueue");
    expect(legacy.json().data).not.toHaveProperty("reviewQueue");
    expect((await offApp.inject({ url: waitingUrl, headers: offHeaders })).statusCode).toBe(422);
    expect(
      (await offApp.inject({ url: "/api/v1/trips/review-summary", headers: offHeaders }))
        .statusCode,
    ).not.toBe(200);

    const request = async (id: string, value: Record<string, unknown>, commandKey = newId()) => {
      const reviewed = await app.inject({
        url: `/api/v1/trips/${id}/review?view=stage3`,
        headers: viewerHeaders,
      });
      expect(reviewed.statusCode).toBe(200);
      const data = reviewed.json().data as S["TripStage3Review"];
      expect(data.sources.manual?.manualRevision.id).toBeDefined();
      expect(data.sources.telemetry).toBeNull();
      return app.inject({
        method: "POST",
        url: `/api/v1/trips/${id}/decisions?view=stage3`,
        headers: {
          ...viewerHeaders,
          origin,
          "x-csrf-token": csrfProtection(on.identity.config).issue(viewerHeaders, actor).token,
          "content-type": "application/json",
          "if-match": String(reviewed.headers.etag),
          "idempotency-key": commandKey,
        },
        payload: {
          factRevisionId: data.factRevisionId,
          reviewedRevisionId: data.sources.manual?.manualRevision.id,
          proposalId: null,
          ...value,
        },
      });
    };
    for (const body of [
      { decision: "accept", reason: null },
      { decision: "reject", reason: "  " },
    ])
      expect((await request(first.tripId, body)).statusCode).toBe(422);
    const accepted = await request(first.tripId, { decision: "accept" });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().data).toMatchObject({ outcome: "accepted", reason: null });
    const returned = await request(second.tripId, {
      decision: "reject",
      reason: "Fictional return feedback",
    });
    expect(returned.statusCode).toBe(200);
    const resolved: S["TripStage3ReviewList"] = await get(`${waitingUrl}&status=resolved`);
    expect(resolved.total).toBe(2);
    expect(
      resolved.items.map((item) => (item.state === "resolved" ? item.outcome : null)).sort(),
    ).toEqual(["accepted", "rejected"]);
    expect((await get(waitingUrl)).total).toBe(0);
    expect(
      (await app.inject({ url: `${waitingUrl}&status=resolved&order=asc`, headers: viewerHeaders }))
        .statusCode,
    ).toBe(422);
    const legacyRead = await get(`/api/v1/trips/${first.tripId}/review`);
    expect(legacyRead).toHaveProperty("trip");
    expect(legacyRead).not.toHaveProperty("sources");
  } finally {
    await app.close();
    await offApp.close();
  }
});

test.each(["above cap", "missing", "unrelated change"] as const)(
  "a held same-source delivered revision with %s cannot be accepted on the old damage",
  async (scenario) => {
    const on = composedModules(undefined, true);
    const { trips, tripDecisions } = on;
    if (!trips || !tripDecisions) throw new Error("SYNTHETIC_COMPOSITION_MISSING");
    const author = await member();
    const login = await on.identity.login(`${dispatcher.userId}@example.invalid`, password);
    const viewer = { cookie: login.cookies.map((value) => value.split(";", 1)[0]).join("; ") };
    const actor = await on.identity.authenticate(new Headers(viewer));
    const app = await createApp({ ...on, checkReadiness: async () => true });
    await configureFirstLevel({ massMaxKg: "20000", cargoDamageMaxPercent: "2.5" });
    try {
      const store = (telemetry: Telemetry) =>
        retryTransaction(unit, (tx) =>
          trips.storeInTransaction(tx, "ets2telemetry", telemetry, {
            ownerUserId: author.userId,
            connection: { state: "unknown", referenceId: null },
          }),
        );
      const original = payload();
      const equal = { available: true, value: 0.025, unit: "fraction" } as const;
      original.snapshot.cargoDamage = equal;
      const { tripId, sourceRecordId } = await store(original);
      const originalId = await factOf({ sourceRecordId });
      const before = await credit(tripId);
      if (!originalId || !before) throw new Error("SYNTHETIC_CREDIT_REQUIRED");
      expect(before).toMatchObject({ credited: true, factId: originalId });
      // VTC-169: staff never propose values, so no earlier staff proposal can be pending here.
      if (scenario === "missing")
        await expect(
          tripDecisions.propose(
            actor,
            tripId,
            newId(),
            (await tripDecisions.review(actor, tripId)).version,
            { actualDistanceM: "123400", evidenceIds: [], reason: "Fictional prior resolution" },
          ),
        ).rejects.toSatisfy(refusedFor([403, 404]));

      const revision = structuredClone(original);
      revision.eventId = newId();
      revision.revision = original.revision + 1;
      revision.type = "trip.corrected";
      const damage =
        scenario === "missing"
          ? ({ available: false, reason: "not-observed", unit: "fraction" } as const)
          : ({ available: true, value: 0.4, unit: "fraction" } as const);
      revision.snapshot.cargoDamage = { ...damage };
      if (scenario === "unrelated change")
        for (const field of ["observedDistance", "deliveredDistance"] as const) {
          const distance = revision.snapshot[field];
          if (distance.available) distance.value = 130000;
        }
      const revised = await store(revision);
      const revisedId = await factOf(revised);
      if (!revisedId) throw new Error("SYNTHETIC_CORRECTED_FACT_REQUIRED");
      expect(revised.tripId).toBe(tripId);
      const retained = await state(tripId);
      expect(retained).toMatchObject({
        decision: "accepted",
        reviewHold: true,
        correctionPending: true,
        currentFactId: originalId,
      });
      expect(await credit(tripId)).toEqual(before);

      const path = `/api/v1/trips/${tripId}`;
      const get = (url: string) => app.inject({ url, headers: viewer });
      const post = (url: string, etag: string, body: object, key = newId()) =>
        app.inject({
          method: "POST",
          url,
          headers: {
            ...viewer,
            origin,
            "if-match": etag,
            "idempotency-key": key,
            "content-type": "application/json",
            "x-csrf-token": csrfProtection(on.identity.config).issue(viewer, actor).token,
          },
          payload: body,
        });
      const direct = (factId: string, decision: "accept" | "reject") => ({
        factRevisionId: factId,
        reviewedRevisionId: factId,
        proposalId: null,
        decision,
        reason: "Fictional final telemetry review",
      });
      const selectNew = scenario !== "unrelated change";
      const rule = {
        rule: "cargo_damage",
        maxPercent: "2.5",
        observedPercent: scenario === "missing" ? null : selectNew ? "40" : "2.5",
        result: scenario === "missing" ? "unknown" : selectNew ? "fail" : "pass",
      };

      for (const query of ["", "?view=stage3"]) {
        const checked = await get(`${path}/review${query}`);
        expect(checked.statusCode).toBe(200);
        expect(checked.json().data).toMatchObject({
          factRevisionId: selectNew ? revisedId : originalId,
          qualificationCheck: { basis: "current", rules: expect.arrayContaining([rule]) },
          acceptance: { mode: "unavailable" },
        });
        const stale = await post(
          `${path}/decisions${query}`,
          String(checked.headers.etag),
          direct(originalId, "accept"),
        );
        expect(stale.statusCode).toBe(409);
        const attempted = await post(
          `${path}/decisions${query}`,
          String(checked.headers.etag),
          direct(revisedId, "accept"),
        );
        expect(attempted.statusCode).toBe(409);
      }
      expect(await credit(tripId)).toEqual(before);
      const staged = await get(`${path}/review?view=stage3`);
      if (scenario === "above cap") {
        const key = newId();
        const reject = () =>
          post(
            `${path}/decisions?view=stage3`,
            String(staged.headers.etag),
            direct(revisedId, "reject"),
            key,
          );
        const reply = await reject();
        expect(reply.statusCode).toBe(200);
        expect(reply.json().data).toMatchObject({
          outcome: "rejected",
          reasonCodes: ["qualification_cargo_damage"],
          basis: { factRevisionId: revisedId },
        });
        const revoked = await credit(tripId);
        expect(revoked).toMatchObject({ credited: false, version: before.version + 1 });
        const replay = await reject();
        expect(replay.statusCode).toBe(200);
        expect(replay.json().data).toEqual(reply.json().data);
        expect(await credit(tripId)).toEqual(revoked);
        expect(await state(tripId)).toMatchObject({
          currentFactId: revisedId,
          decision: "rejected",
          reviewHold: false,
        });
        expect(await trips.detail(author, tripId)).toMatchObject({
          qualificationCheck: { basis: "decision", rules: expect.arrayContaining([rule]) },
        });

        const later = structuredClone(revision);
        later.eventId = newId();
        later.revision = revision.revision + 1;
        const passing = { available: true, value: 0.01, unit: "fraction" } as const;
        later.snapshot.cargoDamage = passing;
        const latestFactId = await factOf(await store(later));
        if (!latestFactId) throw new Error("SYNTHETIC_CORRECTED_FACT_REQUIRED");
        expect(await state(tripId)).toMatchObject({
          currentFactId: revisedId,
          decision: "rejected",
          reviewHold: true,
          correctionPending: true,
        });
        expect(await credit(tripId)).toEqual(revoked);
        const checked = await get(`${path}/review?view=stage3`);
        expect(checked.statusCode).toBe(200);
        expect(checked.json().data).toMatchObject({
          factRevisionId: latestFactId,
          qualificationCheck: {
            basis: "current",
            rules: expect.arrayContaining([
              { rule: "cargo_damage", maxPercent: "2.5", observedPercent: "1", result: "pass" },
            ]),
          },
          acceptance: { mode: "ordinary" },
        });
        const acceptKey = newId();
        const accept = () =>
          post(
            `${path}/decisions?view=stage3`,
            String(checked.headers.etag),
            direct(latestFactId, "accept"),
            acceptKey,
          );
        const accepted = await accept();
        expect(accepted.statusCode).toBe(200);
        expect(accepted.json().data).toMatchObject({
          outcome: "accepted",
          basis: { factRevisionId: latestFactId },
        });
        const restored = await credit(tripId);
        expect(restored).toMatchObject({
          credited: true,
          factId: latestFactId,
          version: before.version + 2,
        });
        const acceptReplay = await accept();
        expect(acceptReplay.statusCode).toBe(200);
        expect(acceptReplay.json().data).toEqual(accepted.json().data);
        expect(await credit(tripId)).toEqual(restored);
      } else {
        // VTC-169: the staff route is gone and an accepted telemetry trip takes no driver
        // correction, so neither can replace the held damage.
        const proposed = await post(`${path}/resolution-proposals`, String(staged.headers.etag), {
          actualDistanceM: "123400",
          evidenceIds: [],
          reason: "Fictional distance evidence",
        });
        expect(proposed.statusCode).toBe(404);
        await expect(
          tripDecisions.propose(author, tripId, newId(), (await state(tripId))?.version as number, {
            actualDistanceM: "123400",
            evidenceIds: [],
            reason: "Fictional driver distance",
          }),
        ).rejects.toMatchObject({ statusCode: 409 });
        expect(await state(tripId)).toMatchObject({
          decision: "accepted",
          reviewHold: true,
          correctionPending: true,
          currentFactId: originalId,
        });
        expect(await credit(tripId)).toEqual(before);
      }
    } finally {
      await app.close();
      await configureFirstLevel({ massMaxKg: "20000" });
    }
  },
);

test("verified proposed event attendance exempts a held damage correction through ordinary acceptance", async () => {
  const author = await member();
  const recordedAt = instant;
  await configureFirstLevel({ massMaxKg: "20000", cargoDamageMaxPercent: "2.5" });
  try {
    const event = await events.create(director, newId(), {
      title: "Fictional attended delivery",
      description: "Fictional confirmed attendance",
      game: "ets2",
      server: "Synthetic",
      organizer: "Fictional company",
      route: "Synthetic route",
      meetingLocation: "Synthetic place",
      meetingAt: new Date(instant + 1800000).toISOString(),
      startsAt: new Date(instant + 3600000).toISOString(),
      endsAt: null,
      visibility: "members",
      originCityId: null,
      destinationCityId: null,
      prescribedCargoId: null,
      prescribedMassKg: null,
      prescribedTrailerTypeId: null,
    });
    const eventId = event.data.event.id;
    await events.respond(author, eventId, newId(), 1, { response: "participating" });
    const p = payload();
    const initialDamage = { available: true, value: 0.025, unit: "fraction" } as const;
    p.snapshot.cargoDamage = initialDamage;
    const { tripId } = await receive(p, author);
    const credited = await credit(tripId);
    expect(credited?.credited).toBe(true);
    const revision = structuredClone(p);
    revision.eventId = newId();
    revision.revision = p.revision + 1;
    revision.type = "trip.corrected";
    const overCap = { available: true, value: 0.4, unit: "fraction" } as const;
    revision.snapshot.cargoDamage = overCap;
    await receive(revision, author);
    const held = await state(tripId);
    if (!held) throw new Error("SYNTHETIC_TRIP_REQUIRED");
    expect(held).toMatchObject({ decision: "accepted", reviewHold: true, correctionPending: true });
    expect(await credit(tripId)).toEqual(credited);

    const associate = (version: number) =>
      service.associate(author, tripId, newId(), version, { eventId });
    await expect(associate(held.version)).rejects.toMatchObject({ statusCode: 409 });
    instant += 3600000;
    await events.setAttendance(director, eventId, newId(), 1, {
      members: [{ memberId: author.userId, attendance: "attended", note: null }],
    });
    const current = await state(tripId);
    if (!current) throw new Error("SYNTHETIC_TRIP_REQUIRED");
    const proposal = await associate(current.version);
    const detail = await service.getProposal(dispatcher, tripId, proposal.data.id);
    expect(detail.data.eventAssociation).toMatchObject({
      eventId,
      attendanceRevisionId: expect.any(String),
    });
    const accepted = await decideProposal(
      dispatcher,
      tripId,
      detail.data.id,
      newId(),
      detail.version,
      {
        decision: "approve",
        reviewedRevisionId: detail.data.revisionId,
        reason: "Fictional confirmed attendance review",
      },
    );
    expect(accepted.data).toMatchObject({
      outcome: "accepted",
      acceptedOverLimits: false,
      basis: { eventId },
    });
    expect(await credit(tripId)).toMatchObject({ credited: true });
    expect(await state(tripId)).toMatchObject({ reviewHold: false, correctionPending: false });
    expect(await tripsService.detail(author, tripId)).toMatchObject({
      qualificationCheck: { status: "event_exempt", basis: "decision", rules: [] },
    });
  } finally {
    instant = recordedAt;
    await configureFirstLevel({ massMaxKg: "20000" });
  }
});

test("a held damage revision keeps the driver-corrected attribution and refuses a direct decision", async () => {
  await configureFirstLevel({ massMaxKg: "20000", cargoDamageMaxPercent: "2.5" });
  try {
    const p = payload();
    p.snapshot.start = { utcMs: null, basis: "unknown", eventSeq: null };
    p.snapshot.evidence.startObserved = false;
    const initialDamage = { available: true, value: 0.025, unit: "fraction" } as const;
    p.snapshot.cargoDamage = initialDamage;
    const r = await receive(p);
    // VTC-169: the driver corrects the unobserved start and another reviewer approves it.
    const resolution = { actualStartAt: new Date(instant - 60000).toISOString() };
    const editable = ((await privateTrip(owner, r.tripId)).correction?.fields ?? []).map(
      (f) => f.field,
    );
    const initial = await correct(r.tripId, {
      ...resolution,
      ...(editable.includes("actualDistanceM") ? { actualDistanceM: "123400" } : {}),
    });
    const accepted = (await approve(r.tripId, initial.data.id)).result;
    const retainedFactId = accepted.data.basis.factRevisionId;
    expect(accepted.data).toMatchObject({
      outcome: "accepted",
      basis: { attributionAt: resolution.actualStartAt, attributionBasis: "staff_resolution" },
    });
    const retainedCredit = await credit(r.tripId);
    expect(retainedCredit).toMatchObject({ credited: true, factId: retainedFactId });

    const later = structuredClone(p);
    later.eventId = newId();
    later.revision = p.revision + 1;
    later.type = "trip.corrected";
    const overCap = { available: true, value: 0.4, unit: "fraction" } as const;
    later.snapshot.cargoDamage = overCap;
    const revised = await receive(later);
    const revisedFactId = await factOf(revised);
    expect(await state(r.tripId)).toMatchObject({
      decision: "accepted",
      reviewHold: true,
      currentFactId: retainedFactId,
    });
    expect(await credit(r.tripId)).toEqual(retainedCredit);

    const damageRule = {
      rule: "cargo_damage",
      maxPercent: "2.5",
      observedPercent: "40",
      result: "fail",
    };
    for (const stage3 of [false, true]) {
      const review = stage3
        ? await service.reviewStage3(dispatcher, r.tripId)
        : await service.review(dispatcher, r.tripId);
      expect(review.data).toMatchObject({
        factRevisionId: retainedFactId,
        evaluation: {
          attributionAt: resolution.actualStartAt,
          attributionBasis: "staff_resolution",
        },
        qualificationCheck: { basis: "current", rules: expect.arrayContaining([damageRule]) },
        acceptance: { mode: "unavailable" },
        canDecide: false,
      });
      await expect(
        service.decide(
          dispatcher,
          r.tripId,
          newId(),
          review.version,
          {
            decision: "reject",
            factRevisionId: retainedFactId,
            reviewedRevisionId: retainedFactId,
            proposalId: null,
            reason: "Fictional incomplete correction",
          },
          stage3,
        ),
      ).rejects.toMatchObject({ statusCode: 409 });
    }

    // Staff no longer propose values and an accepted telemetry trip takes no driver correction,
    // so the held revision keeps the accepted result and its credit. Known limitation (VTC-172).
    const held = await service.review(dispatcher, r.tripId);
    await expect(
      service.propose(dispatcher, r.tripId, newId(), held.version, {
        actualStartAt: resolution.actualStartAt,
        evidenceIds: [],
        reason: "Fictional staff reapproval",
      }),
    ).rejects.toSatisfy(refusedFor([403, 404]));
    await expect(
      correct(r.tripId, { actualStartAt: resolution.actualStartAt }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await state(r.tripId)).toMatchObject({
      decision: "accepted",
      reviewHold: true,
      currentFactId: retainedFactId,
    });
    expect(await credit(r.tripId)).toEqual(retainedCredit);
    expect(revisedFactId).not.toBe(retainedFactId);
  } finally {
    await configureFirstLevel({ massMaxKg: "20000" });
  }
});

test("both review APIs apply the governing telemetry damage on its historical level", async () => {
  const on = composedModules(undefined, true);
  const { trips, manualReports, tripDecisions } = on;
  if (!trips || !manualReports || !tripDecisions) throw new Error("SYNTHETIC_COMPOSITION_MISSING");
  const author = await member();
  const first = await configureFirstLevel({ massMaxKg: "20000", cargoDamageMaxPercent: "0" });
  try {
    const telemetry = payload();
    const damage = { available: true, value: 0.025, unit: "fraction" } as const;
    telemetry.snapshot.cargoDamage = damage;
    const alternativeMass = { available: true, value: 19000, unit: "kg" } as const;
    telemetry.snapshot.job.cargoMass = alternativeMass;
    await qualifications.changeMember(director, author.userId, "ets2", {
      levelId: structuralLevels.ets2[1],
      reason: "Fictional later qualification assignment",
    });
    const submitted = await report(author, manualReports, { cargoDamagePercent: 0 });
    const before = await state(submitted.tripId);
    if (!before) throw new Error("SYNTHETIC_TRIP_REQUIRED");
    await retryTransaction(unit, (tx) =>
      trips.storeInTransaction(tx, "ets2telemetry", telemetry, {
        ownerUserId: author.userId,
        connection: { state: "unknown", referenceId: null },
        canonical: { tripId: submitted.tripId, expectedVersion: before.version },
      }),
    );

    for (const stage3 of [false, true]) {
      const review = stage3
        ? await tripDecisions.reviewStage3(dispatcher, submitted.tripId)
        : await tripDecisions.review(dispatcher, submitted.tripId);
      expect(review.data.acceptance).toMatchObject({
        mode: "unavailable",
        blockedReasonCodes: ["telemetry_source_present"],
      });
      expect(review.data.qualificationCheck.level?.id).toBe(structuralLevels.ets2[stage3 ? 0 : 1]);
      expect(review.data.qualificationCheck.rules).toContainEqual({
        rule: "cargo_damage",
        ...(stage3 ? {} : { basisLevelName: first.level.name }),
        maxPercent: "0",
        observedPercent: "2.5",
        result: "fail",
      });
      await expect(
        tripDecisions.decide(
          dispatcher,
          submitted.tripId,
          newId(),
          review.version,
          {
            decision: "accept",
            factRevisionId: review.data.factRevisionId,
            reviewedRevisionId: submitted.currentRevision.id,
            proposalId: null,
            reason: "Fictional attempted acceptance",
          },
          stage3,
        ),
      ).rejects.toMatchObject({ statusCode: 409 });
    }
    expect(await credit(submitted.tripId)).toBeUndefined();
  } finally {
    await configureFirstLevel({ massMaxKg: "20000" });
  }
});

test("Stage 3 review keeps both independent sources and gates retained manual results against historical telemetry", async () => {
  const on = composedModules(undefined, true);
  if (!on.trips || !on.manualReports || !on.tripDecisions)
    throw new Error("SYNTHETIC_COMPOSITION_MISSING");
  const author = await member();
  const submitted = await report(author, on.manualReports);
  const checked = await on.tripDecisions.reviewStage3(dispatcher, submitted.tripId);
  const accepted = await on.tripDecisions.decide(
    dispatcher,
    submitted.tripId,
    newId(),
    checked.version,
    {
      decision: "accept",
      proposalId: null,
      factRevisionId: checked.data.factRevisionId,
      reviewedRevisionId: submitted.currentRevision.id,
      reason: "  ",
    },
    true,
  );
  expect(accepted.data.reason).toBeNull();
  // The driver proposes a correction while the trip is still manual-only.
  const proposal = await on.tripDecisions.propose(
    author,
    submitted.tripId,
    newId(),
    accepted.version,
    {
      reason: "Fictional supported manual distance change",
      evidenceIds: submitted.currentRevision.fields.evidenceIds,
      actualDistanceM: "125000",
    },
  );
  const telemetry = overweight();
  const damage = { available: true, value: 0.25, unit: "fraction" } as const;
  telemetry.snapshot.cargoDamage = damage;
  const incoming = await retryTransaction(
    unit,
    (tx) =>
      on.trips?.storeInTransaction(tx, "ets2telemetry", telemetry, {
        ownerUserId: author.userId,
        connection: { state: "unknown", referenceId: null },
        canonical: { tripId: submitted.tripId, expectedVersion: proposal.version },
      }) ?? Promise.reject(new Error("SYNTHETIC_TRIPS_MISSING")),
  );
  expect(incoming.tripId).toBe(submitted.tripId);
  const detail = await on.tripDecisions.reviewStage3(dispatcher, submitted.tripId);
  expect(detail.data.summary.decision).toBe("accepted");
  expect(detail.data.effectiveFacts?.provider).toBe("manual");
  expect(detail.data.sources.manual?.manualRevision.id).toBe(submitted.currentRevision.id);
  expect(detail.data.sources.telemetry?.normalizedFacts).toMatchObject({
    provider: "ets2telemetry",
    sourceRecordId: incoming.sourceRecordId,
    cargoDamagePercent: 25,
  });
  expect(detail.data.sources.telemetry?.normalizedFacts.factRevisionId).not.toBe(
    detail.data.effectiveFacts?.factRevisionId,
  );
  expect(
    detail.data.sources.telemetry?.facts.every(
      (fact) => fact.evidenceRecordId === incoming.sourceRecordId,
    ),
  ).toBe(true);
  expect(detail.data.acceptance).toMatchObject({
    mode: "unavailable",
    blockedReasonCodes: expect.arrayContaining(["telemetry_source_present"]),
  });
  const retainedCredit = await credit(submitted.tripId);
  expect(retainedCredit?.factId).toBe(accepted.data.basis.factRevisionId);

  const id = submitted.tripId;
  const saved = await on.tripDecisions.getProposal(dispatcher, id, proposal.data.id);
  const [before, auditBefore] = await Promise.all([state(id), audits(id)]);
  const login = await on.identity.login(`${dispatcher.userId}@example.invalid`, password);
  const cookie = login.cookies.map((entry) => entry.split(";", 1)[0]).join("; ");
  const headers = {
    cookie,
    origin,
    "content-type": "application/json",
    "x-csrf-token": csrfProtection(on.identity.config).issue(
      { cookie },
      await on.identity.authenticate(new Headers({ cookie })),
    ).token,
    "if-match": `"v${saved.version}"`,
  };

  const app = await createApp({ ...on, checkReadiness: async () => true });
  try {
    const direct = {
      decision: "accept",
      proposalId: null,
      factRevisionId: detail.data.factRevisionId,
      reviewedRevisionId: submitted.currentRevision.id,
      reason: "Fictional review",
    };
    for (const [url, body, code, match] of [
      [`/api/v1/trips/${id}/decisions?view=stage3`, direct, "STATE_CONFLICT", headers["if-match"]],
      [`/api/v1/trips/${id}/decisions`, direct, "STATE_CONFLICT", headers["if-match"]],
      [
        `/api/v1/trips/${id}/proposals/${saved.data.id}/decisions`,
        {
          decision: "approve",
          reviewedRevisionId: saved.data.revisionId,
          reason: "Fictional staff review",
        },
        "VERSION_CONFLICT",
        `"v${saved.version - 1}"`,
      ],
      [
        `/api/v1/trips/${id}/proposals/${saved.data.id}/decisions`,
        { decision: "approve", reviewedRevisionId: newId(), reason: "Fictional staff review" },
        "VERSION_CONFLICT",
        headers["if-match"],
      ],
      [
        `/api/v1/trips/${id}/proposals/${saved.data.id}/decisions`,
        {
          decision: "approve",
          reviewedRevisionId: saved.data.revisionId,
          reason: "Fictional staff review",
        },
        // The correction predates the late telemetry, so its support is obsolete.
        "VERSION_CONFLICT",
        headers["if-match"],
      ],
    ] as const) {
      const response = await app.inject({
        method: "POST",
        url,
        headers: { ...headers, "if-match": match, "idempotency-key": newId() },
        payload: body,
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code, url).toBe(code);
    }
  } finally {
    await app.close();
  }
  expect(await state(id)).toEqual(before);
  expect(await credit(id)).toEqual(retainedCredit);
  expect(await audits(id)).toEqual(auditBefore);
  expect((await on.tripDecisions.getProposal(dispatcher, id, saved.data.id)).data.state).toBe(
    "pending",
  );
  const finalDetail = await on.tripDecisions.reviewStage3(dispatcher, id);
  expect(finalDetail.data.decisions.map((decision) => decision.id)).toEqual([accepted.data.id]);
});
test("Disabled queue tracks exact transitions and paged repair restores proven historical re-entry and stale reason rows", async () => {
  const author = await member();
  const submitted = await report(author);
  const firstClock = (await state(submitted.tripId))?.queuedAt;
  expect(firstClock).toBe(submitted.currentRevision.submittedAt);
  const returned = await decide(submitted.tripId, "return");
  expect((await state(submitted.tripId))?.queuedAt).toBeNull();
  instant += 2000;
  const fields = submitted.currentRevision.fields;
  if (!("origin" in fields)) throw new Error("SYNTHETIC_MANUAL_V2_REQUIRED");
  const resumed = await manual.reviseReport(author, submitted.id, newId(), submitted.version, {
    fields: { ...fields, ...manualReferenceDates, actualDistanceM: "124000" },
    expectedTripVersion: returned.version,
  });
  expect((await state(submitted.tripId))?.queuedAt).toBe(resumed.currentRevision.submittedAt);
  instant += 2000;
  await manual.reviseReport(author, submitted.id, newId(), resumed.version, {
    fields: { ...fields, ...manualReferenceDates, actualDistanceM: "125000" },
    expectedTripVersion: resumed.tripVersion,
  });
  expect((await state(submitted.tripId))?.queuedAt).toBe(resumed.currentRevision.submittedAt);
  await control.query("UPDATE trips SET queued_at=created_at WHERE id=?", [submitted.tripId]);
  await control.query("INSERT INTO trip_review_reasons (trip_id,code) VALUES (?,?)", [
    submitted.tripId,
    "fictional_obsolete_reason",
  ]);
  await unit.run((tx) =>
    unit
      .client(tx)
      .insert(trips)
      .values(
        Array.from({ length: 26 }, () => ({
          id: newId(),
          ownerId: author.userId,
          game: "ats" as const,
          version: 1,
          outcome: "none" as const,
          recording: "unknown" as const,
          decision: "unassessed" as const,
          assessmentPending: false,
          reviewReasons: [],
          createdAt: iso(),
        })),
      ),
  );
  await control.execute("DELETE FROM qualification_assignments WHERE user_id=? AND game='ats'", [
    author.userId,
  ]);
  const states = async () => {
    const [rows] = await control.execute<RowDataPacket[]>(
      "SELECT game,CAST(id AS CHAR) id,ended_at FROM qualification_assignments WHERE user_id=? ORDER BY game,assigned_at",
      [author.userId],
    );
    return rows;
  };
  const qualificationsBefore = await states();
  expect(qualificationsBefore.some(({ game }) => game === "ats")).toBe(false);
  const scan = async (verify: boolean) => {
    let cursor: string | undefined,
      mismatches = 0;
    do {
      const result = await unit.run((tx) =>
        service.repairReviewQueueInTransaction(tx, cursor, verify),
      );
      expect(result.processed).toBeLessThanOrEqual(25);
      mismatches += result.mismatches;
      cursor = result.nextCursor ?? undefined;
    } while (cursor);
    return mismatches;
  };
  expect(await scan(true)).toBeGreaterThan(0);
  expect(await states()).toEqual(qualificationsBefore);
  expect((await state(submitted.tripId))?.queuedAt).toBe(firstClock);
  await scan(false);
  await scan(false);
  expect(await scan(true)).toBe(0);
  expect(await states()).toEqual(qualificationsBefore);
  const [codes] = await control.query<RowDataPacket[]>(
    "SELECT code FROM trip_review_reasons WHERE trip_id=? ORDER BY code",
    [submitted.tripId],
  );
  const nowHeld = await state(submitted.tripId);
  expect(nowHeld?.queuedAt).toBe(resumed.currentRevision.submittedAt);
  expect(codes.map((row) => row.code)).toEqual(nowHeld?.reviewReasons);
}, 60000);

test("trip reads omit a persisted wrong-game event candidate", async () => {
  const who = await member();
  const created = await events.create(director, newId(), {
    title: "Fictional other-game convoy",
    description: "Fictional invalid association",
    game: "ats",
    server: "Synthetic",
    organizer: "Fictional company",
    meetingLocation: "Fictional yard",
    route: "Fictional route",
    meetingAt: new Date(instant + 1800000).toISOString(),
    startsAt: new Date(instant + 3600000).toISOString(),
    endsAt: null,
    visibility: "members",
    originCityId: null,
    destinationCityId: null,
    prescribedCargoId: null,
    prescribedMassKg: null,
    prescribedTrailerTypeId: null,
  });
  const eventId = created.data.event.id;
  const submitted = await report(who, manual, { eventId });
  const [saved] = await unit.run((tx) =>
    unit
      .client(tx)
      .select({ eventId: tripEventAssociations.eventId })
      .from(tripEventAssociations)
      .where(eq(tripEventAssociations.tripId, submitted.tripId)),
  );
  expect(saved).toEqual({ eventId });
  const trip = await state(submitted.tripId);
  expect(trip).toMatchObject({ game: "ets2", decision: "pending_review" });
  const q = String(trip?.number);
  expect((await tripsService.list(who, { scope: "mine", q })).items[0]).toMatchObject({
    id: submitted.tripId,
    event: null,
  });
  expect((await tripsService.list(dispatcher, { scope: "review", q })).items[0]).toMatchObject({
    id: submitted.tripId,
    event: null,
  });
  expect(await tripsService.detail(who, submitted.tripId)).toMatchObject({
    view: "private",
    summary: { event: null },
  });
  expect((await service.review(dispatcher, submitted.tripId)).data.trip.summary.event).toBeNull();
});

test("event v1.2 complete distance accounting shows actual distance while partial recording still awaits review", async () => {
  const who = await member(),
    p = payload();
  p.contract.minor = 2;
  p.snapshot.recordingCompleteness = "partial";
  p.snapshot.trailers.complete = false;
  p.snapshot.evidence.ruleContextComplete = false;
  p.snapshot.evidence.reasons = ["game-restart"];
  p.snapshot.hardModeResult = "unknown";
  p.snapshot.accounting = { distance: "complete", fuel: "partial" };
  const r = await receive(p, who),
    row = await state(r.tripId);
  expect(row).toMatchObject({
    outcome: "delivered",
    recording: "partial",
    actualDistanceM: "123400.000000000000000000",
    decision: "pending_review",
  });
  expect(row?.reviewReasons).toEqual(
    expect.arrayContaining(["recording_not_supported", "whole_trip_distance_unknown"]),
  );
  expect(row?.reviewReasons).not.toContain("actual_distance_unknown");
  expect(await credit(r.tripId)).toBeUndefined();
  const review = await service.review(dispatcher, r.tripId);
  expect(review.data.trip.effectiveFacts).toMatchObject({
    actualDistanceM: "123400",
    wholeTripDistanceSupported: false,
  });
  // The recording gaps would be confirmed on accept; the unproven trailer still blocks it.
  expect(review.data.acceptance).toEqual({
    mode: "unavailable",
    blockedReasonCodes: ["trailer_context_unknown"],
    confirmation: {
      reasonCodes: ["recording_not_supported", "whole_trip_distance_unknown"],
      creditedDistanceM: "123400",
      actualStartAt: new Date(Date.parse(iso()) - 60000).toISOString(),
      actualCompletedAt: iso(),
    },
  });
});
test("event v1.2 complete distance accounting accepts a complete recording despite a client fuel accounting reason", async () => {
  const p = payload();
  p.contract.minor = 2;
  p.snapshot.hardModeResult = "qualified";
  p.snapshot.evidence.ruleContextComplete = false;
  p.snapshot.evidence.reasons = ["accounting-unavailable"];
  p.snapshot.accounting = { distance: "complete", fuel: "partial" };
  const r = await receive(p),
    row = await state(r.tripId);
  expect(row).toMatchObject({
    outcome: "delivered",
    recording: "complete",
    decision: "accepted",
    reviewHold: false,
  });
  expect(row?.reviewReasons).toEqual([]);
  expect((await credit(r.tripId))?.credited).toBe(true);
  const review = await service.review(dispatcher, r.tripId);
  expect(review.data.trip.effectiveFacts).toMatchObject({
    actualDistanceM: "123400",
    wholeTripDistanceSupported: true,
    ruleContextComplete: false,
  });
  // v1.1 has no distance accounting, so the same client reason still routes review.
  const legacy = payload();
  legacy.contract.minor = 1;
  legacy.snapshot.hardModeResult = "qualified";
  legacy.snapshot.evidence.ruleContextComplete = false;
  legacy.snapshot.evidence.reasons = ["accounting-unavailable"];
  const held = await state((await receive(legacy)).tripId);
  expect(held).toMatchObject({ decision: "pending_review" });
  expect(held?.reviewReasons).toContain("whole_trip_distance_unknown");
});

// VTC-173: a reviewer may accept a partial telemetry recording on the distance it measured.
const MEASURED_M = 362577.1484375;
type Quantity = Telemetry["snapshot"]["observedDistance"];
// The wire quantities carry their unit; the payload type leaves it out.
const quantity = (value: number | null, unit: "m" | "kg" = "m"): Quantity => {
  const wire =
    value === null
      ? { available: false as const, reason: "not-observed", unit }
      : { available: true as const, value, unit };
  return wire;
};
/** A delivered v1.2 trip the client recorded only in part; every other required fact is known. */
function partialPayload(distance: "partial" | "complete" = "partial") {
  const p = payload();
  p.contract.minor = 2;
  p.snapshot.recordingCompleteness = "partial";
  p.snapshot.evidence.reasons = ["game-restart"];
  p.snapshot.evidence.ruleContextComplete = false;
  p.snapshot.hardModeResult = "qualified";
  p.snapshot.accounting = { distance, fuel: "partial" };
  p.snapshot.observedDistance = quantity(MEASURED_M);
  p.snapshot.deliveredDistance = quantity(MEASURED_M);
  p.snapshot.job.cargoMass = quantity(16750.400390625, "kg");
  return p;
}
const recordingGaps = [
  "actual_distance_unknown",
  "recording_not_supported",
  "whole_trip_distance_unknown",
];
function stage3Modules() {
  const on = composedModules(undefined, true);
  const { trips, manualReports, tripDecisions } = on;
  if (!trips || !manualReports || !tripDecisions) throw new Error("SYNTHETIC_COMPOSITION_MISSING");
  return {
    trips,
    manualReports,
    tripDecisions,
    receive: (p: Telemetry, who: Actor, target?: { tripId: string; expectedVersion: number }) =>
      retryTransaction(unit, (tx) =>
        trips.storeInTransaction(tx, "ets2telemetry", p, {
          ownerUserId: who.userId,
          connection: { state: "unknown", referenceId: null },
          ...(target ? { canonical: target } : {}),
        }),
      ),
    /** A Stage 3 direct acceptance of the reviewed telemetry fact, without a note. */
    accept: async (
      id: string,
      reviewer = dispatcher,
      commandKey = newId(),
      extra: { reason?: string } = {},
    ) => {
      const review = await tripDecisions.reviewStage3(reviewer, id);
      return tripDecisions.decide(
        reviewer,
        id,
        commandKey,
        review.version,
        {
          decision: "accept",
          factRevisionId: review.data.factRevisionId,
          reviewedRevisionId: review.data.factRevisionId,
          proposalId: null,
          ...extra,
        },
        true,
      );
    },
  };
}
async function resolutionRows(tripId: string) {
  const [rows] = await control.execute<RowDataPacket[]>(
    "SELECT CAST(author_id AS CHAR) author, CAST(base_fact_id AS CHAR) base, reason, changes, evidence_ids evidenceIds FROM trip_resolutions WHERE trip_id=?",
    [tripId],
  );
  return rows;
}
async function progressOf(who: Actor) {
  return (await qualifications.list(who, "ets2")).mine?.progress;
}

test("a reviewer accepts a partial recording on the measured distance, recorded as a reviewer confirmation", async () => {
  const on = stage3Modules(),
    driver = await member(),
    startAt = new Date(instant - 60000).toISOString(),
    completedAt = iso();
  const before = await progressOf(driver);
  const r = await on.receive(partialPayload(), driver),
    row = await state(r.tripId);
  // Automatic acceptance stays strict (AC5).
  expect(row).toMatchObject({
    decision: "pending_review",
    recording: "partial",
    actualDistanceM: null,
  });
  expect(row?.reviewReasons).toEqual(expect.arrayContaining(recordingGaps));
  expect(await credit(r.tripId)).toBeUndefined();
  const sourceFactId = row?.currentFactId as string;
  const [sourceBefore] = await control.execute<RowDataPacket[]>(
    "SELECT kind, actual_distance_m, measured_segment_m, whole_trip_distance_supported, start_basis, start_verified FROM trip_facts WHERE id=?",
    [sourceFactId],
  );

  // The review shows the gaps as a confirmation, not as blockers, and checks the measured distance.
  for (const review of [
    await on.tripDecisions.reviewStage3(dispatcher, r.tripId),
    await on.tripDecisions.review(dispatcher, r.tripId),
  ]) {
    expect(review.data.factRevisionId).toBe(sourceFactId);
    expect(review.data.acceptance).toEqual({
      mode: "ordinary",
      blockedReasonCodes: [],
      confirmation: {
        reasonCodes: recordingGaps,
        creditedDistanceM: "362577.1484375",
        actualStartAt: startAt,
        actualCompletedAt: completedAt,
      },
    });
    expect(review.data.canDecide).toBe(true);
    expect(review.data.qualificationCheck.rules).toContainEqual(
      expect.objectContaining({ rule: "distance", result: "pass", observedM: "362577.1484375" }),
    );
    expect(review.data.evaluation).toMatchObject({
      attributionBasis: "actual_start",
      reportingAt: completedAt,
    });
  }
  const review = await on.tripDecisions.reviewStage3(dispatcher, r.tripId);
  // The source comparison keeps the raw source fact.
  expect(review.data.sources.telemetry?.normalizedFacts).toMatchObject({
    actualDistanceM: null,
    wholeTripDistanceSupported: false,
  });
  expect((await state(r.tripId))?.version).toBe(review.version);

  instant += 1000;
  const commandKey = newId();
  const accepted = await on.accept(r.tripId, dispatcher, commandKey);
  expect(accepted.data).toMatchObject({
    outcome: "accepted",
    reviewerId: dispatcher.userId,
    reviewedRevisionId: sourceFactId,
    reason: null,
    acceptedOverLimits: false,
    reasonCodes: ["accepted_measured_distance", "supported_rules_passed"],
    basis: { attributionAt: startAt, attributionBasis: "actual_start", reportingAt: completedAt },
  });
  const derivedId = accepted.data.basis.factRevisionId;
  expect(derivedId).not.toBe(sourceFactId);
  expect(await state(r.tripId)).toMatchObject({
    decision: "accepted",
    reviewHold: false,
    currentFactId: derivedId,
    recording: "partial",
    actualDistanceM: "362577.148437500000000000",
    actualStart: startAt,
    actualEnd: completedAt,
    reportingAt: completedAt,
  });
  // The measured distance is credited and counts towards qualification progress (AC3).
  expect(await credit(r.tripId)).toMatchObject({
    credited: true,
    accepted: true,
    factId: derivedId,
    actualDistanceM: "362577.148437500000000000",
  });
  expect(await progressOf(driver)).toEqual({
    trips: (before?.trips ?? 0) + 1,
    distanceM: "362577.1484375",
  });
  const [stored] = await control.execute<RowDataPacket[]>(
    "SELECT qualification_snapshot snapshot FROM trip_decisions WHERE id=?",
    [accepted.data.id],
  );
  expect(stored[0]?.snapshot.rules).toContainEqual(
    expect.objectContaining({ rule: "distance", observedM: "362577.1484375" }),
  );

  // Provenance: a reviewer-authored resolution on the untouched source fact, no driver proposal.
  expect(await resolutionRows(r.tripId)).toEqual([
    {
      author: dispatcher.userId,
      base: sourceFactId,
      reason: "accepted_measured_distance",
      changes: { actualDistanceM: "362577.1484375" },
      evidenceIds: [],
    },
  ]);
  expect(await correctionRows(r.tripId)).toMatchObject({
    proposals: 0,
    resolutions: 1,
    decisions: 1,
    facts: 2,
  });
  const [sourceAfter] = await control.execute<RowDataPacket[]>(
    "SELECT kind, actual_distance_m, measured_segment_m, whole_trip_distance_supported, start_basis, start_verified FROM trip_facts WHERE id=?",
    [sourceFactId],
  );
  expect(sourceAfter).toEqual(sourceBefore);
  const derived = (
    await unit.run((tx) => tripsService.adjudication.facts(tx, [derivedId], true))
  ).get(derivedId)?.evidence;
  expect(derived).toMatchObject({
    recording: "partial",
    wholeTripDistanceSupported: true,
    actualDistanceM: { status: "known", value: "362577.1484375" },
    start: { utc: startAt, basis: "event", verifiedActual: true },
  });
  expect(
    derived?.actualDistanceM.status === "known" && derived.actualDistanceM.sourceField,
  ).toMatch(/^resolution\/[0-9a-f-]{36}\/actualDistanceM$/);
  expect((await audits(r.tripId)).filter((a) => a.operation === "report.reviewed")).toEqual([
    { operation: "report.reviewed", actor: dispatcher.userId, reason: "staff_review" },
  ]);
  // The driver sees an accepted, final trip with the measured distance.
  const view = await privateTrip(driver, r.tripId);
  expect(view.summary.decision).toBe("accepted");
  expect(view.effectiveFacts).toMatchObject({
    actualDistanceM: "362577.1484375",
    wholeTripDistanceSupported: true,
  });
  expect(view.correction?.canPropose ?? false).toBe(false);
  // A decided trip has nothing left to confirm.
  expect(
    (await on.tripDecisions.reviewStage3(deputy, r.tripId)).data.acceptance.confirmation,
  ).toBeUndefined();

  // Exact replay returns the same decision without a second confirmation; changed input conflicts.
  const replay = await on.tripDecisions.decide(
    dispatcher,
    r.tripId,
    commandKey,
    review.version,
    {
      decision: "accept",
      factRevisionId: sourceFactId,
      reviewedRevisionId: sourceFactId,
      proposalId: null,
    },
    true,
  );
  expect(replay.data).toEqual(accepted.data);
  await expect(
    on.tripDecisions.decide(
      dispatcher,
      r.tripId,
      commandKey,
      review.version,
      {
        decision: "accept",
        factRevisionId: sourceFactId,
        reviewedRevisionId: sourceFactId,
        proposalId: null,
        reason: "Fictional changed note",
      },
      true,
    ),
  ).rejects.toMatchObject({ statusCode: 409, publicCode: "IDEMPOTENCY_CONFLICT" });
  expect(await correctionRows(r.tripId)).toMatchObject({ resolutions: 1, decisions: 1, facts: 2 });
  expect(await progressOf(driver)).toEqual({
    trips: (before?.trips ?? 0) + 1,
    distanceM: "362577.1484375",
  });

  // A later staff rejection removes the credit; a late source revision keeps the result for review.
  instant += 1000;
  const rejected = await on.tripDecisions.decide(
    deputy,
    r.tripId,
    newId(),
    (await on.tripDecisions.reviewStage3(deputy, r.tripId)).version,
    {
      decision: "reject",
      factRevisionId: derivedId,
      reviewedRevisionId: derivedId,
      proposalId: null,
      reason: "Fictional later rejection",
    },
    true,
  );
  expect(rejected.data.outcome).toBe("rejected");
  expect(await credit(r.tripId)).toMatchObject({ credited: false });
  expect((await progressOf(driver))?.trips).toBe(before?.trips ?? 0);
});

test("accepting a confirmed checkpoint start attributes the level by the reviewer's confirmation", async () => {
  const on = stage3Modules(),
    driver = await member(),
    startAt = new Date(instant - 60000).toISOString();
  const p = partialPayload("complete");
  p.snapshot.start = { utcMs: instant - 60000, basis: "checkpoint", eventSeq: null };
  const r = await on.receive(p, driver);
  expect((await state(r.tripId))?.reviewReasons).toEqual(
    expect.arrayContaining(["actual_start_unknown", "recording_not_supported"]),
  );
  const review = await on.tripDecisions.reviewStage3(dispatcher, r.tripId);
  expect(review.data.acceptance).toMatchObject({
    mode: "ordinary",
    confirmation: {
      reasonCodes: [
        "actual_distance_unknown",
        "actual_start_unknown",
        "recording_not_supported",
        "whole_trip_distance_unknown",
      ],
      creditedDistanceM: "362577.1484375",
      actualStartAt: startAt,
    },
  });
  expect(review.data.evaluation).toMatchObject({
    attributionAt: startAt,
    attributionBasis: "staff_resolution",
  });
  const accepted = await on.accept(r.tripId, dispatcher, newId(), { reason: "Fictional check" });
  expect(accepted.data).toMatchObject({
    outcome: "accepted",
    reason: "Fictional check",
    basis: { attributionAt: startAt, attributionBasis: "staff_resolution" },
  });
  expect(await resolutionRows(r.tripId)).toEqual([
    expect.objectContaining({
      author: dispatcher.userId,
      reason: "Fictional check",
      changes: { actualDistanceM: "362577.1484375", actualStartAt: startAt },
    }),
  ]);
  const derivedId = accepted.data.basis.factRevisionId;
  const derived = (
    await unit.run((tx) => tripsService.adjudication.facts(tx, [derivedId], true))
  ).get(derivedId)?.evidence;
  expect(derived?.start).toEqual({ utc: startAt, basis: "staff-resolution", verifiedActual: true });
  expect(await state(r.tripId)).toMatchObject({ actualStart: startAt, decision: "accepted" });
  expect(await credit(r.tripId)).toMatchObject({ credited: true, factId: derivedId });
});

test("a level edit after the review read fences an accept whose level only the confirmed start resolves", async () => {
  const on = stage3Modules(),
    driver = await member();
  const p = partialPayload("complete");
  p.snapshot.start = { utcMs: instant - 60000, basis: "checkpoint", eventSeq: null };
  const r = await on.receive(p, driver);
  const body = (read: Awaited<ReturnType<typeof on.tripDecisions.reviewStage3>>) => ({
    decision: "accept" as const,
    factRevisionId: read.data.factRevisionId,
    reviewedRevisionId: read.data.factRevisionId,
    proposalId: null,
  });
  try {
    const read = await on.tripDecisions.reviewStage3(dispatcher, r.tripId);
    // The source fact alone cannot attribute a level; the reviewer saw the confirmed start's.
    expect(read.data.qualificationCheck.level?.id).toBe(structuralLevels.ets2[0]);
    expect(read.data.acceptance).toMatchObject({ mode: "ordinary", confirmation: {} });
    const rows = await correctionRows(r.tripId);
    expect(rows).toMatchObject({ resolutions: 0, decisions: 0, facts: 1 });
    // A limit edit that the trip still passes, so only the support fence can refuse the accept.
    await configureFirstLevel({ massMaxKg: "30000" });
    expect((await state(r.tripId))?.version).toBe(read.version);
    await expect(
      on.tripDecisions.decide(dispatcher, r.tripId, newId(), read.version, body(read), true),
    ).rejects.toMatchObject({ statusCode: 409, publicCode: "VERSION_CONFLICT" });
    expect(await correctionRows(r.tripId)).toEqual(rows);
    expect(await resolutionRows(r.tripId)).toEqual([]);
    expect(await credit(r.tripId)).toBeUndefined();
    expect((await state(r.tripId))?.decision).toBe("pending_review");
    // A fresh read of the unchanged trip shows the edited level and accepts.
    const fresh = await on.tripDecisions.reviewStage3(dispatcher, r.tripId);
    expect(fresh.version).toBeGreaterThan(read.version);
    expect(
      fresh.data.qualificationCheck.rules.find((rule) => rule.rule === "cargo_mass"),
    ).toMatchObject({ maxKg: "30000", result: "pass" });
    const accepted = await on.tripDecisions.decide(
      dispatcher,
      r.tripId,
      newId(),
      fresh.version,
      body(fresh),
      true,
    );
    expect(accepted.data).toMatchObject({
      outcome: "accepted",
      basis: { attributionBasis: "staff_resolution" },
    });
    expect(await correctionRows(r.tripId)).toMatchObject({
      resolutions: 1,
      decisions: 1,
      facts: 2,
    });
    expect(await credit(r.tripId)).toMatchObject({ credited: true });
  } finally {
    await configureFirstLevel({ massMaxKg: "20000" });
  }
});

test.each([
  {
    name: "a receipt-time start",
    change: (p: Telemetry) => {
      p.snapshot.start = { utcMs: instant - 60000, basis: "receipt", eventSeq: null };
    },
  },
  {
    name: "a clock anomaly",
    change: (p: Telemetry) => {
      p.snapshot.evidence.clockAnomaly = true;
    },
  },
  {
    name: "a start after the completion",
    change: (p: Telemetry) => {
      p.snapshot.start.utcMs = instant + 60000;
    },
  },
  {
    name: "no measured distance",
    change: (p: Telemetry) => {
      p.snapshot.observedDistance = quantity(null);
      p.snapshot.deliveredDistance = quantity(null);
    },
  },
  {
    name: "a zero measured distance",
    change: (p: Telemetry) => {
      p.snapshot.observedDistance = quantity(0);
      p.snapshot.deliveredDistance = quantity(0);
    },
  },
])("a partial recording with $name still needs the driver's correction", async ({ change }) => {
  const on = stage3Modules(),
    driver = await member(),
    p = partialPayload();
  change(p);
  const r = await on.receive(p, driver);
  expect((await state(r.tripId))?.decision).toBe("pending_review");
  const review = await on.tripDecisions.reviewStage3(dispatcher, r.tripId);
  expect(review.data.acceptance.mode).toBe("unavailable");
  expect(review.data.acceptance.confirmation).toBeUndefined();
  expect(review.data.acceptance.blockedReasonCodes).toEqual(
    expect.arrayContaining(["recording_not_supported", "whole_trip_distance_unknown"]),
  );
  expect(review.data.correctionReview).toMatchObject({
    canReturn: true,
    blockedOnlyByEditable: true,
  });
  const rows = await correctionRows(r.tripId);
  await expect(on.accept(r.tripId)).rejects.toMatchObject({
    statusCode: 409,
    publicCode: "RESOLUTION_REQUIRED",
  });
  expect(await correctionRows(r.tripId)).toEqual(rows);
  expect(rows).toMatchObject({ resolutions: 0, decisions: 0 });
  expect(await credit(r.tripId)).toBeUndefined();
});

test("an unknown required fact, an unresolved level, a manual report or the owner keep the confirmation from accepting", async () => {
  const on = stage3Modules(),
    driver = await member();
  // A restarted trip without a proven trailer: the trailer blocks, the recording gaps only warn.
  const unknownTrailer = partialPayload();
  unknownTrailer.snapshot.trailers = { complete: false, items: [] };
  const trailerTrip = await on.receive(unknownTrailer, driver);
  const blocked = await on.tripDecisions.reviewStage3(dispatcher, trailerTrip.tripId);
  expect(blocked.data.acceptance).toMatchObject({
    mode: "unavailable",
    blockedReasonCodes: ["trailer_context_unknown"],
    confirmation: { reasonCodes: recordingGaps },
  });
  expect(blocked.data.correctionReview?.canReturn).toBe(true);
  await expect(on.accept(trailerTrip.tripId)).rejects.toMatchObject({
    statusCode: 409,
    publicCode: "RESOLUTION_REQUIRED",
  });
  expect(await correctionRows(trailerTrip.tripId)).toMatchObject({ resolutions: 0, decisions: 0 });
  // The return for fixes still works on it.
  const returned = await on.tripDecisions.decide(
    dispatcher,
    trailerTrip.tripId,
    newId(),
    blocked.version,
    {
      decision: "reject",
      factRevisionId: blocked.data.factRevisionId,
      reviewedRevisionId: blocked.data.factRevisionId,
      proposalId: null,
      reason: "Fictional missing trailer",
      returnForFixes: true,
    },
    true,
  );
  expect(returned.data.reasonCodes).toContain("returned_for_fixes");

  // No qualification level at the start: the level history blocks.
  const unassigned = partialPayload();
  unassigned.snapshot.start.utcMs = Date.parse("2026-10-01T10:00:00.000Z");
  const early = await on.receive(unassigned, driver);
  const history = await on.tripDecisions.reviewStage3(dispatcher, early.tripId);
  expect(history.data.acceptance.mode).toBe("unavailable");
  expect(history.data.acceptance.blockedReasonCodes).not.toEqual(
    expect.arrayContaining(["recording_not_supported"]),
  );
  await expect(on.accept(early.tripId)).rejects.toMatchObject({ statusCode: 409 });
  expect(await correctionRows(early.tripId)).toMatchObject({ resolutions: 0, decisions: 0 });

  // A group with a manual report keeps its own rules.
  const submitted = await report(driver, on.manualReports);
  const before = await state(submitted.tripId);
  await on.receive(partialPayload(), driver, {
    tripId: submitted.tripId,
    expectedVersion: before?.version as number,
  });
  const mixed = await on.tripDecisions.reviewStage3(dispatcher, submitted.tripId);
  expect(mixed.data.acceptance.confirmation).toBeUndefined();
  expect(mixed.data.acceptance.mode).toBe("unavailable");

  // The owner never reviews the trip; a legacy reviewer-author gets no confirmation either.
  const author = await member(["driver", "dispatcher"]),
    own = await on.receive(partialPayload(), author);
  await expect(on.tripDecisions.reviewStage3(author, own.tripId)).rejects.toMatchObject({
    statusCode: 403,
    publicCode: "SELF_REVIEW_FORBIDDEN",
  });
  const legacy = await service.review(author, own.tripId);
  expect(legacy.data.acceptance.confirmation).toBeUndefined();
  expect(legacy.data.acceptance.mode).toBe("unavailable");
  await expect(
    service.decide(author, own.tripId, newId(), legacy.version, {
      decision: "accept",
      factRevisionId: legacy.data.factRevisionId,
      reviewedRevisionId: legacy.data.factRevisionId,
      proposalId: null,
      reason: "Fictional own acceptance",
    }),
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(await correctionRows(own.tripId)).toMatchObject({ resolutions: 0, decisions: 0 });
  // Another reviewer can still accept it.
  expect((await on.accept(own.tripId)).data.outcome).toBe("accepted");
});

test("a driver correction is decided first and its distance wins over the measured one", async () => {
  const on = stage3Modules(),
    driver = await member();
  const r = await on.receive(partialPayload(), driver);
  const proposed = await correct(r.tripId, { actualDistanceM: "130000" }, driver);
  // While the correction waits, the reviewer decides it rather than the measured distance.
  const pending = await on.tripDecisions.reviewStage3(dispatcher, r.tripId);
  expect(pending.data.acceptance.confirmation).toBeUndefined();
  expect(pending.data.acceptance.mode).toBe("unavailable");
  expect(pending.data.correctionReview?.proposalAcceptance?.mode).toBe("ordinary");
  const rows = await correctionRows(r.tripId);
  await expect(on.accept(r.tripId)).rejects.toMatchObject({ statusCode: 409 });
  expect(await correctionRows(r.tripId)).toEqual(rows);
  const { result } = await approve(r.tripId, proposed.data.id);
  expect(result.data.outcome).toBe("accepted");
  expect(result.data.reasonCodes).not.toContain("accepted_measured_distance");
  // The approved correction of a partial recording is credited with the driver's distance (AC7).
  expect(await credit(r.tripId)).toMatchObject({
    credited: true,
    actualDistanceM: "130000.000000000000000000",
  });
  expect(await resolutionRows(r.tripId)).toEqual([
    expect.objectContaining({ author: driver.userId, changes: { actualDistanceM: "130000" } }),
  ]);
  expect((await progressOf(driver))?.distanceM).toBe("130000");
});

test("concurrent accepts, a newer source revision and a stale over-limit flag confirm at most once", async () => {
  const on = stage3Modules(),
    driver = await member();
  // Two reviewers accept the same review version: one confirmation, decision and credit.
  const raced = await on.receive(partialPayload(), driver),
    seen = await on.tripDecisions.reviewStage3(dispatcher, raced.tripId);
  const body = {
    decision: "accept" as const,
    factRevisionId: seen.data.factRevisionId,
    reviewedRevisionId: seen.data.factRevisionId,
    proposalId: null,
  };
  const results = await Promise.allSettled(
    [dispatcher, deputy].map((who) =>
      on.tripDecisions.decide(who, raced.tripId, newId(), seen.version, body, true),
    ),
  );
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(results.find((result) => result.status === "rejected")).toMatchObject({
    reason: { statusCode: 409 },
  });
  expect(await correctionRows(raced.tripId)).toMatchObject({
    resolutions: 1,
    decisions: 1,
    facts: 2,
  });
  expect(await credit(raced.tripId)).toMatchObject({ credited: true, version: 1 });

  // A newer source revision after the review read: nothing is confirmed on the obsolete one.
  const p = partialPayload(),
    stale = await on.receive(p, driver),
    read = await on.tripDecisions.reviewStage3(dispatcher, stale.tripId);
  const later = structuredClone(p);
  later.eventId = newId();
  later.revision = p.revision + 1;
  later.type = "trip.corrected";
  later.snapshot.observedDistance = quantity(370000);
  await on.receive(later, driver);
  const rows = await correctionRows(stale.tripId);
  await expect(
    on.tripDecisions.decide(
      dispatcher,
      stale.tripId,
      newId(),
      read.version,
      {
        decision: "accept",
        factRevisionId: read.data.factRevisionId,
        reviewedRevisionId: read.data.factRevisionId,
        proposalId: null,
      },
      true,
    ),
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(await correctionRows(stale.tripId)).toEqual(rows);
  expect(rows).toMatchObject({ resolutions: 0, decisions: 0 });

  // An over-limit flag on an ordinary confirmed accept rolls the derived fact back.
  const flagged = await receive(partialPayload());
  const before = await correctionRows(flagged.tripId);
  await expect(overLimitDecide(flagged.tripId, true)).rejects.toMatchObject({
    statusCode: 409,
    publicCode: "RESOLUTION_REQUIRED",
  });
  expect(await correctionRows(flagged.tripId)).toEqual(before);
  expect(before).toMatchObject({ resolutions: 0, facts: 1 });
  expect((await state(flagged.tripId))?.decision).toBe("pending_review");
  // The legacy direct accept records the same confirmation.
  const legacy = await decide(flagged.tripId);
  expect(legacy.data.reasonCodes).toEqual(["accepted_measured_distance", "supported_rules_passed"]);
  expect(await resolutionRows(flagged.tripId)).toEqual([
    expect.objectContaining({ author: dispatcher.userId, reason: "Fictional evidence review" }),
  ]);
});

test("a late source revision after a confirmed acceptance keeps the result and credit for review", async () => {
  const on = stage3Modules(),
    driver = await member(),
    p = partialPayload();
  const r = await on.receive(p, driver);
  const accepted = await on.accept(r.tripId);
  const kept = await credit(r.tripId);
  expect(kept).toMatchObject({ credited: true, factId: accepted.data.basis.factRevisionId });
  const later = structuredClone(p);
  later.eventId = newId();
  later.revision = p.revision + 1;
  later.type = "trip.corrected";
  later.snapshot.observedDistance = quantity(370000);
  await on.receive(later, driver);
  const row = await state(r.tripId);
  expect(row).toMatchObject({ decision: "accepted", reviewHold: true });
  expect(row?.reviewReasons).toContain("confirmed_facts_require_review");
  expect(await credit(r.tripId)).toEqual(kept);
});

const qualityHolds = [
  "quality_supported_conflict",
  "quality_incomparable_snapshots",
  "quality_cannot_replace_supported_snapshot",
  "trailer_context_conflict",
];
// A game restart loses recording completeness, rule context and the proven trailer chain.
const restarted = (p: Telemetry) => {
  p.snapshot.recordingCompleteness = "partial";
  p.snapshot.trailers.complete = false;
  p.snapshot.evidence.ruleContextComplete = false;
  p.snapshot.evidence.reasons = ["game-restart"];
};
const factOf = async (receipt: { sourceRecordId: string }) =>
  (await unit.run((tx) => tripsService.sourceEvidenceInTransaction(tx, receipt.sourceRecordId)))
    ?.factRevisionId;
const measured = (p: Telemetry, distanceM: number, fuelL: number) => {
  if (p.snapshot.observedDistance.available) p.snapshot.observedDistance.value = distanceM;
  if (p.snapshot.fuelUsed.available) p.snapshot.fuelUsed.value = fuelL;
};

test("a restarted telemetry trip advances through every revision to its delivered snapshot without a quality hold", async () => {
  const who = await member(),
    opened = payload("started");
  opened.snapshot.recordingCompleteness = "complete";
  const refreshed = structuredClone(opened);
  refreshed.eventId = newId();
  refreshed.revision = 2;
  measured(refreshed, 40000, 0);
  const resumed = structuredClone(refreshed);
  resumed.eventId = newId();
  resumed.revision = 3;
  restarted(resumed);
  measured(resumed, 80000, 21.6);
  const delivered = payload();
  delivered.source = structuredClone(opened.source);
  delivered.snapshot.start = structuredClone(opened.snapshot.start);
  delivered.revision = 4;
  restarted(delivered);
  measured(delivered, 123400, 43.2);
  let tripId: string | undefined;
  for (const p of [opened, refreshed, resumed, delivered]) {
    const r = await receive(p, who);
    tripId ??= r.tripId;
    expect(r.tripId).toBe(tripId);
    expect((await state(tripId))?.currentFactId).toBe(await factOf(r));
  }
  const row = await state(tripId as string);
  expect(row).toMatchObject({
    outcome: "delivered",
    recording: "partial",
    actualDistanceM: null,
    decision: "pending_review",
  });
  for (const code of qualityHolds) expect(row?.reviewReasons).not.toContain(code);
  // Review comes only from the delivered snapshot's own evidence.
  expect(row?.reviewReasons).toEqual(
    expect.arrayContaining(["recording_not_supported", "trailer_context_unknown"]),
  );
  const review = await service.review(dispatcher, tripId as string);
  expect(review.data.trip.effectiveFacts).toMatchObject({
    factRevisionId: row?.currentFactId,
    actualCompletedAt: iso(),
  });
  // Only the unknown trailer blocks a reviewer; the partial recording is a confirmation.
  expect(review.data.acceptance).toMatchObject({
    mode: "unavailable",
    blockedReasonCodes: ["trailer_context_unknown"],
    confirmation: {
      reasonCodes: expect.arrayContaining(recordingGaps),
      creditedDistanceM: "123400",
    },
  });
  expect(await credit(tripId as string)).toBeUndefined();
});

test.each([
  {
    name: "an incomplete chain of the same body type advances",
    change: (p: Telemetry) => {
      p.snapshot.trailers.complete = false;
    },
    held: false,
  },
  {
    name: "an unknown chain advances",
    change: (p: Telemetry) => {
      p.snapshot.trailers = { complete: false, items: [] };
    },
    held: false,
  },
  {
    name: "a complete chain of another body type is held",
    change: (p: Telemetry) => {
      const [first] = p.snapshot.trailers.items;
      if (first) first.bodyType = { available: true, value: "fixture_flatbed" };
    },
    held: true,
  },
  {
    name: "an incomplete chain of another known body type is held",
    change: (p: Telemetry) => {
      p.snapshot.trailers.complete = false;
      const [first] = p.snapshot.trailers.items;
      if (first) first.bodyType = { available: true, value: "fixture_flatbed" };
    },
    held: true,
  },
])("an open revision changing a proven trailer chain: $name", async ({ change, held }) => {
  const who = await member(),
    opened = payload("started");
  opened.snapshot.recordingCompleteness = "complete";
  const first = await receive(opened, who),
    before = await state(first.tripId);
  const next = structuredClone(opened);
  next.eventId = newId();
  next.revision = 2;
  measured(next, 15000, 12.5);
  change(next);
  const r = await receive(next, who),
    after = await state(first.tripId),
    stored = await unit.run((tx) => tripsService.sourceEvidenceInTransaction(tx, r.sourceRecordId));
  if (held) {
    // Ingestion records the conflict on the held revision; assessment keeps it as a review reason.
    expect(after).toMatchObject({
      currentFactId: before?.currentFactId,
      decision: "pending_review",
      reviewHold: true,
    });
    expect(stored?.reasonCodes).toContain("trailer_context_conflict");
    expect(after?.reviewReasons).toContain("trailer_context_conflict");
  } else {
    expect(after).toMatchObject({ currentFactId: stored?.factRevisionId, reviewHold: false });
    for (const code of qualityHolds) {
      expect(after?.reviewReasons).not.toContain(code);
      expect(stored?.reasonCodes).not.toContain(code);
    }
  }
});

// A revision held by ingestion keeps the old current fact, is never the decision basis and keeps
// its conflict as a review reason until staff decide.
async function heldBy(code: string, tripId: string, receipt: { sourceRecordId: string }) {
  const after = await state(tripId),
    stored = await unit.run((tx) =>
      tripsService.sourceEvidenceInTransaction(tx, receipt.sourceRecordId),
    );
  expect(stored?.reasonCodes).toContain(code);
  expect(after?.currentFactId).not.toBe(stored?.factRevisionId);
  expect(after).toMatchObject({ decision: "pending_review", reviewHold: true });
  expect(after?.reviewReasons).toContain(code);
  expect(await credit(tripId)).toBeUndefined();
  return after;
}
const heldChange = (tripId: string, receipt: { sourceRecordId: string }) =>
  heldBy("trailer_context_conflict", tripId, receipt);
test.each([
  { name: "an unknown chain then a complete one", unproven: "unknown", complete: true },
  {
    name: "an incomplete chain then another incomplete one",
    unproven: "incomplete",
    complete: false,
  },
] as const)(
  "a changed body type is held after an unproven revision in between: $name",
  async ({ unproven, complete }) => {
    const who = await member(),
      opened = payload("started");
    opened.snapshot.recordingCompleteness = "complete";
    const first = await receive(opened, who);
    const middle = structuredClone(opened);
    middle.eventId = newId();
    middle.revision = 2;
    measured(middle, 40000, 10);
    if (unproven === "unknown") middle.snapshot.trailers = { complete: false, items: [] };
    else middle.snapshot.trailers.complete = false;
    const between = await receive(middle, who),
      advanced = await state(first.tripId);
    expect(advanced?.currentFactId).toBe(await factOf(between));
    const changedChain = (p: Telemetry) => {
      p.snapshot.trailers.complete = complete;
      const [trailer] = p.snapshot.trailers.items;
      if (trailer) trailer.bodyType = { available: true, value: "fixture_flatbed" };
    };
    // Every revision reporting the changed chain stays held: a held one never becomes the reference.
    for (const revision of [3, 4]) {
      const changed = structuredClone(opened);
      changed.eventId = newId();
      changed.revision = revision;
      measured(changed, 40000 + revision * 1000, 10 + revision);
      changedChain(changed);
      const after = await heldChange(first.tripId, await receive(changed, who));
      expect(after?.currentFactId).toBe(advanced?.currentFactId);
    }
    const delivered = payload();
    delivered.source = structuredClone(opened.source);
    delivered.snapshot.start = structuredClone(opened.snapshot.start);
    delivered.revision = 5;
    changedChain(delivered);
    const after = await heldChange(first.tripId, await receive(delivered, who));
    expect(after).toMatchObject({ currentFactId: advanced?.currentFactId, outcome: "open" });
  },
);

test("a changed body type is held against a proven chain older than many unproven complete revisions", async () => {
  const who = await member(),
    opened = payload("started");
  opened.snapshot.recordingCompleteness = "complete";
  const first = await receive(opened, who);
  let latest = opened,
    current: string | undefined;
  // More complete chains with an unknown body type than any fixed lookup window.
  for (let revision = 2; revision <= 13; revision++) {
    const next = structuredClone(latest);
    next.eventId = newId();
    next.revision = revision;
    measured(next, revision * 1000, revision);
    const [trailer] = next.snapshot.trailers.items;
    if (trailer) trailer.bodyType = { available: false, reason: "not-observed" };
    const r = await receive(next, who);
    current = await factOf(r);
    expect((await state(first.tripId))?.currentFactId).toBe(current);
    latest = next;
  }
  const changed = structuredClone(latest);
  changed.eventId = newId();
  changed.revision = 14;
  const [trailer] = changed.snapshot.trailers.items;
  if (trailer) trailer.bodyType = { available: true, value: "fixture_flatbed" };
  // Ingestion holds the revision; the open trip keeps its current fact and stays in review.
  expect((await heldChange(first.tripId, await receive(changed, who)))?.currentFactId).toBe(
    current,
  );
  const again = structuredClone(changed);
  again.eventId = newId();
  again.revision = 15;
  expect((await heldChange(first.tripId, await receive(again, who)))?.currentFactId).toBe(current);
  const delivered = payload();
  delivered.source = structuredClone(opened.source);
  delivered.snapshot.start = structuredClone(opened.snapshot.start);
  delivered.revision = 16;
  const [body] = delivered.snapshot.trailers.items;
  if (body) body.bodyType = { available: true, value: "fixture_flatbed" };
  expect(await heldChange(first.tripId, await receive(delivered, who))).toMatchObject({
    currentFactId: current,
    outcome: "open",
  });
});

test("a held delivered superset with equal metrics after an unknown chain is never auto-accepted", async () => {
  const who = await member(),
    opened = payload("started");
  opened.snapshot.recordingCompleteness = "complete";
  measured(opened, 0, 38.5);
  const first = await receive(opened, who);
  const middle = structuredClone(opened);
  middle.eventId = newId();
  middle.revision = 2;
  middle.snapshot.trailers = { complete: false, items: [] };
  measured(middle, 123400, 38.5);
  const between = await receive(middle, who);
  expect((await state(first.tripId))?.currentFactId).toBe(await factOf(between));
  // Every shared metric matches, so the held snapshot strictly extends the current one.
  const delivered = payload();
  delivered.source = structuredClone(opened.source);
  delivered.snapshot.start = structuredClone(opened.snapshot.start);
  delivered.revision = 3;
  const [trailer] = delivered.snapshot.trailers.items;
  if (trailer) trailer.bodyType = { available: true, value: "fixture_flatbed" };
  expect(await heldChange(first.tripId, await receive(delivered, who))).toMatchObject({
    currentFactId: await factOf(between),
    outcome: "open",
  });
});

test("a later revision held by a held terminal's guards is never auto-accepted", async () => {
  const who = await member(),
    opened = payload("started");
  opened.snapshot.recordingCompleteness = "complete";
  measured(opened, 0, 38.5);
  const first = await receive(opened, who),
    current = await factOf(first);
  const delivered = payload();
  delivered.source = structuredClone(opened.source);
  delivered.snapshot.start = structuredClone(opened.snapshot.start);
  delivered.revision = 2;
  const changed = structuredClone(delivered),
    [trailer] = changed.snapshot.trailers.items;
  if (trailer) trailer.bodyType = { available: true, value: "fixture_flatbed" };
  expect((await heldChange(first.tripId, await receive(changed, who)))?.currentFactId).toBe(
    current,
  );
  // The correction keeps the opening chain, so only the held terminal's guards hold it.
  const corrected = structuredClone(delivered);
  corrected.eventId = newId();
  corrected.revision = 3;
  corrected.type = "trip.corrected";
  for (const field of ["observedDistance", "deliveredDistance"] as const) {
    const distance = corrected.snapshot[field];
    if (distance.available) distance.value = 130000;
  }
  expect(
    await heldBy("actualDistanceM_conflict", first.tripId, await receive(corrected, who)),
  ).toMatchObject({ currentFactId: current, outcome: "open", actualDistanceM: null });
});

// VTC-141: author-safe trip sources, cargo damage and depot companies.
async function seedCompany(
  code: string,
  depots: { city: string; hidden?: boolean }[],
  options: { name?: string; hidden?: boolean; logo?: Buffer } = {},
) {
  const companyId = newId(),
    depotIds = new Map<string, string>();
  await unit.run(async (tx) => {
    const db = unit.client(tx);
    await db.insert(catalogCompanies).values({
      id: companyId,
      game: "ets2",
      code: Buffer.from(code),
      nameEn: options.name ?? `Fictional ${code}`,
      nameRu: null,
      hidden: options.hidden ?? false,
    });
    for (const depot of depots) {
      const id = newId();
      depotIds.set(depot.city, id);
      await db.insert(catalogCompanyCities).values({
        id,
        game: "ets2",
        companyId,
        cityId: ids.get(depot.city) as string,
        hidden: depot.hidden ?? false,
      });
    }
    if (options.logo)
      await db.insert(catalogCompanyLogos).values({
        companyId,
        png: options.logo,
        byteLength: options.logo.length,
        sha256: createHash("sha256").update(options.logo).digest(),
        updatedAt: iso(),
      });
  });
  return { companyId, depot: (city: string) => depotIds.get(city) as string };
}
function located(origin: string | null, destination: string | null, damage: number | null) {
  const p = payload();
  for (const [place, code] of [
    [p.snapshot.job.origin, origin],
    [p.snapshot.job.destination, destination],
  ] as const)
    place.companyId =
      code === null
        ? { available: false, reason: "not-observed" }
        : { available: true, value: code };
  const cargoDamage =
    damage === null
      ? { available: false, reason: "not-observed", unit: "fraction" }
      : { available: true, value: damage, unit: "fraction" };
  p.snapshot.cargoDamage = cargoDamage as Telemetry["snapshot"]["cargoDamage"];
  return p;
}
async function companyColumns(messageId: string) {
  const [rows] = await control.execute<RowDataPacket[]>(
    "SELECT CAST(origin_depot_id AS CHAR) originDepot, CAST(destination_depot_id AS CHAR) destinationDepot, CAST(origin_company_code AS CHAR) originCode, CAST(destination_company_code AS CHAR) destinationCode FROM trip_facts WHERE message_id=?",
    [messageId],
  );
  return { ...rows[0] };
}
async function privateRead(actor: Actor, tripId: string, target: Trips = tripsService) {
  const view = await target.detail(actor, tripId);
  if (view.view !== "private") throw Error("SYNTHETIC_PRIVATE_VIEW_EXPECTED");
  return view;
}
const authorKeys = [
  "correction",
  "decisions",
  "effectiveFacts",
  "evidence",
  "manualRevision",
  "pendingProposalId",
  "qualificationCheck",
  "reviewReasonCodes",
  "sources",
  "summary",
  "view",
];
function expectAuthorSafe(view: S["TripPrivate"]) {
  expect(Object.keys(view).sort()).toEqual(authorKeys);
  // The author sees the same five-rule check as staff, without acceptance or decision authority.
  expect(Object.keys(view.qualificationCheck ?? {}).sort()).toEqual([
    "basis",
    "level",
    "outcome",
    "reasonCode",
    "rules",
    "status",
  ]);
  if (view.qualificationCheck?.status === "checked")
    expect(view.qualificationCheck.rules.map((rule) => rule.rule)).toEqual([
      "cargo_mass",
      "distance",
      "trailer_types",
      "adr",
      "hard_mode",
    ]);
  for (const source of view.sources ?? [])
    expect(Object.keys(source).sort()).toEqual([
      "actualDistanceM",
      "effective",
      "kind",
      "receivedAt",
      "state",
    ]);
  expect(JSON.stringify(view)).not.toMatch(
    /"acceptance"|"canDecide"|"blockedReasonCodes"|"candidates?"|"dismiss|"confidence"|"sourceRecordId"|"png"/,
  );
}

test("author trip read shows telemetry sources, cargo damage and depot companies", async () => {
  const logo = Buffer.from("fictional-vtc141-logo");
  const alpha = await seedCompany("fixture_vtc141_alpha", [{ city: "fixture_north" }], {
      name: "Fictional Depot Co",
      logo,
    }),
    // Its only depot is in the origin city, so it is not recognized at the destination.
    beta = await seedCompany("fixture_vtc141_beta", [{ city: "fixture_north" }]),
    hidden = await seedCompany("fixture_vtc141_hidden", [{ city: "fixture_north", hidden: true }]);
  const known = await receive(located("fixture_vtc141_alpha", "fixture_vtc141_beta", 0.375));
  const view = await privateRead(owner, known.tripId);
  expectAuthorSafe(view);
  expect(view.effectiveFacts).toMatchObject({
    provider: "ets2telemetry",
    cargoDamagePercent: 37.5,
    originCompany: {
      state: "resolved",
      companyId: alpha.companyId,
      depotId: alpha.depot("fixture_north"),
      name: "Fictional Depot Co",
      code: "fixture_vtc141_alpha",
      hidden: false,
      logo: {
        version: createHash("sha256").update(logo).digest("hex").slice(0, 16),
        byteLength: logo.length,
      },
    },
    destinationCompany: { state: "unresolved", code: "fixture_vtc141_beta" },
  });
  expect(view.effectiveFacts?.destinationCompany).toEqual({
    state: "unresolved",
    code: "fixture_vtc141_beta",
  });
  expect(view.sources).toEqual([
    {
      kind: "ets2telemetry",
      receivedAt: known.firstReceivedAt,
      actualDistanceM: "123400",
      state: "delivered",
      effective: true,
    },
  ]);
  expect(await companyColumns(known.sourceRecordId)).toEqual({
    originDepot: alpha.depot("fixture_north"),
    destinationDepot: null,
    originCode: "fixture_vtc141_alpha",
    destinationCode: "fixture_vtc141_beta",
  });
  expect(beta.depot("fixture_south")).toBeUndefined();

  const missing = await receive(located("fixture_vtc141_unknown", null, null));
  const unresolved = await privateRead(owner, missing.tripId);
  expectAuthorSafe(unresolved);
  expect(unresolved.effectiveFacts).toMatchObject({
    cargoDamagePercent: null,
    originCompany: { state: "unresolved", code: "fixture_vtc141_unknown" },
    destinationCompany: null,
  });
  expect(await companyColumns(missing.sourceRecordId)).toEqual({
    originDepot: null,
    destinationDepot: null,
    originCode: "fixture_vtc141_unknown",
    destinationCode: null,
  });

  const concealed = await receive(located("fixture_vtc141_hidden", null, 0));
  expect((await privateRead(owner, concealed.tripId)).effectiveFacts).toMatchObject({
    cargoDamagePercent: 0,
    originCompany: {
      state: "resolved",
      depotId: hidden.depot("fixture_north"),
      hidden: true,
      logo: null,
    },
  });

  // A fact stored before VTC-141 has no company columns and is never backfilled.
  await control.execute(
    "UPDATE trip_facts SET origin_depot_id=NULL, destination_depot_id=NULL, origin_company_code=NULL, destination_company_code=NULL WHERE message_id=?",
    [known.sourceRecordId],
  );
  expect((await privateRead(owner, known.tripId)).effectiveFacts).toMatchObject({
    cargoDamagePercent: 37.5,
    originCompany: null,
    destinationCompany: null,
  });
});

test("author manual read shows selected depot companies, damage and the linked event", async () => {
  const origin = await seedCompany("fixture_vtc141_gamma", [{ city: "fixture_north" }], {
      name: "Fictional Origin Haulage",
    }),
    destination = await seedCompany("fixture_vtc141_delta", [{ city: "fixture_south" }]);
  const title = "Fictional VTC-141 convoy";
  const created = await events.create(director, newId(), {
    title,
    description: "Fictional linked event",
    game: "ets2",
    server: "Synthetic",
    organizer: "Fictional company",
    meetingLocation: "Fictional yard",
    route: "Fictional route",
    meetingAt: new Date(instant + 1800000).toISOString(),
    startsAt: new Date(instant + 3600000).toISOString(),
    endsAt: null,
    visibility: "members",
    originCityId: null,
    destinationCityId: null,
    prescribedCargoId: null,
    prescribedMassKg: null,
    prescribedTrailerTypeId: null,
  });
  const eventId = created.data.event.id;
  const submitted = await report(owner, manual, {
    eventId,
    originCompanyId: origin.companyId,
    destinationCompanyId: destination.companyId,
    cargoDamagePercent: 12.5,
  });
  const view = await privateRead(owner, submitted.tripId);
  expectAuthorSafe(view);
  expect(view.summary.event).toEqual({ id: eventId, title });
  expect(view.effectiveFacts).toMatchObject({
    provider: "manual",
    cargoDamagePercent: 12.5,
    originCompany: {
      state: "resolved",
      companyId: origin.companyId,
      depotId: origin.depot("fixture_north"),
      name: "Fictional Origin Haulage",
      code: "fixture_vtc141_gamma",
      hidden: false,
      logo: null,
    },
    destinationCompany: {
      state: "resolved",
      companyId: destination.companyId,
      depotId: destination.depot("fixture_south"),
      code: "fixture_vtc141_delta",
    },
  });
  expect(view.sources).toEqual([
    {
      kind: "manual",
      receivedAt: submitted.currentRevision.submittedAt,
      actualDistanceM: "123400",
      state: "delivered",
      effective: true,
    },
  ]);
  const [message] = await unit.run((tx) =>
    unit
      .client(tx)
      .select({ messageId: tripFacts.messageId })
      .from(tripFacts)
      .where(eq(tripFacts.id, view.effectiveFacts?.factRevisionId as string)),
  );
  expect(await companyColumns(message?.messageId as string)).toEqual({
    originDepot: origin.depot("fixture_north"),
    destinationDepot: destination.depot("fixture_south"),
    originCode: "fixture_vtc141_gamma",
    destinationCode: "fixture_vtc141_delta",
  });

  const plain = await report();
  const without = await privateRead(owner, plain.tripId);
  expectAuthorSafe(without);
  expect(without.summary.event).toBeNull();
  expect(without.effectiveFacts).toMatchObject({
    provider: "manual",
    cargoDamagePercent: null,
    originCompany: null,
    destinationCompany: null,
  });
  expect(without.sources).toEqual([
    expect.objectContaining({ kind: "manual", effective: true, state: "delivered" }),
  ]);
});

test("author and reviewer share the author-safe sources of a two-source trip; reviewer fields stay reviewer-only", async () => {
  const on = composedModules(undefined, true);
  if (!on.trips || !on.manualReports || !on.tripDecisions)
    throw new Error("SYNTHETIC_COMPOSITION_MISSING");
  const author = await member(),
    stranger = await member();
  const submitted = await report(author, on.manualReports);
  await expect(on.trips.detail(stranger, submitted.tripId)).rejects.toMatchObject({
    statusCode: 404,
  });
  const checked = await on.tripDecisions.reviewStage3(dispatcher, submitted.tripId);
  const accepted = await on.tripDecisions.decide(
    dispatcher,
    submitted.tripId,
    newId(),
    checked.version,
    {
      decision: "accept",
      proposalId: null,
      factRevisionId: checked.data.factRevisionId,
      reviewedRevisionId: submitted.currentRevision.id,
      reason: "Fictional review",
    },
    true,
  );
  const telemetry = located(null, null, 0.25);
  const incoming = await retryTransaction(
    unit,
    (tx) =>
      on.trips?.storeInTransaction(tx, "ets2telemetry", telemetry, {
        ownerUserId: author.userId,
        connection: { state: "unknown", referenceId: null },
        canonical: { tripId: submitted.tripId, expectedVersion: accepted.version },
      }) ?? Promise.reject(new Error("SYNTHETIC_TRIPS_MISSING")),
  );
  const view = await privateRead(author, submitted.tripId, on.trips);
  expectAuthorSafe(view);
  expect(view.sources).toEqual([
    {
      kind: "ets2telemetry",
      receivedAt: incoming.firstReceivedAt,
      actualDistanceM: expect.any(String),
      state: "delivered",
      effective: false,
    },
    {
      kind: "manual",
      receivedAt: submitted.currentRevision.submittedAt,
      actualDistanceM: "123400",
      state: "delivered",
      effective: true,
    },
  ]);
  expect(view.effectiveFacts?.provider).toBe("manual");
  const reviewer = await on.tripDecisions.reviewStage3(dispatcher, submitted.tripId);
  expect(view.sources?.[0]?.actualDistanceM).toBe(
    reviewer.data.sources.telemetry?.normalizedFacts.actualDistanceM,
  );
  expect(reviewer.data.sources.telemetry?.normalizedFacts.cargoDamagePercent).toBe(25);
  expect(reviewer.data).toHaveProperty("acceptance");
  expect(reviewer.data).toHaveProperty("canDecide");
  expect(reviewer.data.effectiveFacts).toMatchObject({
    cargoDamagePercent: null,
    originCompany: null,
    destinationCompany: null,
  });
  await expect(on.tripDecisions.reviewStage3(author, submitted.tripId)).rejects.toMatchObject({
    statusCode: 403,
  });
  const staff = await privateRead(dispatcher, submitted.tripId, on.trips);
  expect(Object.keys(staff).sort()).toEqual(authorKeys);
  expect(staff.sources).toEqual(view.sources);
  const company = await on.trips.detail(stranger, submitted.tripId);
  expect(company.view).toBe("summary");
  expect(company).not.toHaveProperty("sources");
  expect(company).not.toHaveProperty("effectiveFacts");
});

test("a derived current fact keeps its report source effective and drops a depot outside a changed city", async () => {
  const alpha = await seedCompany("fixture_vtc141_epsilon", [{ city: "fixture_north" }]);
  const r = await report(owner, manual, { originCompanyId: alpha.companyId }),
    evidence = r.currentRevision.fields.evidenceIds;
  await decide(r.tripId);
  const a = await resolveDistance(r.tripId, "200000", { evidenceIds: evidence });
  const view = await privateRead(owner, r.tripId);
  expectAuthorSafe(view);
  expect(view.effectiveFacts).toMatchObject({
    factRevisionId: a.result.data.basis.factRevisionId,
    actualDistanceM: "200000",
  });
  // The source entry shows what the report said, not the driver's correction.
  expect(view.sources).toEqual([
    {
      kind: "manual",
      receivedAt: r.currentRevision.submittedAt,
      actualDistanceM: "123400",
      state: "delivered",
      effective: true,
    },
  ]);
  expect(view.effectiveFacts?.originCompany).toMatchObject({
    state: "resolved",
    depotId: alpha.depot("fixture_north"),
  });
  const moved = await resolveDistance(r.tripId, "210000", {
    evidenceIds: evidence,
    originCityId: ids.get("fixture_south") as string,
  });
  const after = await privateRead(owner, r.tripId);
  expect(after.effectiveFacts?.factRevisionId).toBe(moved.result.data.basis.factRevisionId);
  expect(after.effectiveFacts?.originCompany).toEqual({
    state: "unresolved",
    code: "fixture_vtc141_epsilon",
  });
  expect(after.effectiveFacts?.actualDistanceM).toBe("210000");
  expect(after.sources?.[0]).toMatchObject({
    kind: "manual",
    actualDistanceM: "123400",
    effective: true,
  });
});

test("HTTP author trip read serializes sources and the qualification check", async () => {
  const r = await receive(located(null, null, 0.5)),
    login = await identity.login(`${owner.userId}@example.invalid`, password),
    cookie = login.cookies.map((c) => c.split(";", 1)[0]).join("; "),
    app = await createApp({
      identity,
      trips: tripsService,
      tripDecisions: service,
      checkReadiness: async () => true,
    });
  try {
    const response = await app.inject({ url: `/api/v1/trips/${r.tripId}`, headers: { cookie } });
    expect(response.statusCode).toBe(200);
    const view = response.json().data as S["TripPrivate"];
    expectAuthorSafe(view);
    expect(view.sources).toEqual([
      expect.objectContaining({ kind: "ets2telemetry", effective: true }),
    ]);
    expect(view.effectiveFacts).toMatchObject({
      cargoDamagePercent: 50,
      originCompany: null,
      destinationCompany: null,
    });
  } finally {
    await app.close();
  }
});

test("pending typed manual reports accept compatible attached telemetry including Hard Mode without equating wrong or unclassified bodies", async () => {
  const types = (await catalogs.trailerTypes(director, { game: "ets2", limit: 100 })).items;
  const box = types.find((row) => row.code === "dryvan")!,
    cold = types.find((row) => row.code === "refrigerated")!;
  const on = composedModules(undefined, true);
  if (!on.trips || !on.manualReports || !on.tripDecisions)
    throw new Error("SYNTHETIC_COMPOSITION_MISSING");
  ids.set("semantic_attached_box", box.id);
  await configureFirstLevel({
    trailers: { basis: "type", mode: "selected", typeIds: [box.id] },
    hardModeRequired: true,
  });
  try {
    for (const classification of [box.id, cold.id, null]) {
      const variant = await catalogs.create(director, "trailers", newId(), {
        game: "ets2",
        code: `_typed_attached_${newId()}`,
        nameEn: "Fictional attached body",
        trailerTypeId: classification,
      });
      const author = await member();
      const submitted = await report(author, on.manualReports, {
        trailerType: "semantic_attached_box",
      });
      const p = payload();
      p.contract.minor = 1;
      p.snapshot.hardModeResult = "qualified";
      p.snapshot.trailers.items[0]!.bodyType = { available: true, value: variant.code };
      const before = await state(submitted.tripId);
      const incoming = await retryTransaction(unit, (tx) =>
        on.trips!.storeInTransaction(tx, "ets2telemetry", p, {
          ownerUserId: author.userId,
          connection: { state: "unknown", referenceId: null },
          canonical: { tripId: submitted.tripId, expectedVersion: before!.version },
        }),
      );
      const evidence = await unit.run((tx) =>
        on.trips!.sourceEvidenceInTransaction(tx, incoming.sourceRecordId),
      );
      if (classification === box.id) {
        expect(evidence?.reasonCodes).not.toContain("trailer_context_conflict");
        const review = await on.tripDecisions.reviewStage3(dispatcher, submitted.tripId);
        expect(review.data.acceptance.mode).toBe("ordinary");
        expect(review.data.factRevisionId).toBe(evidence?.factRevisionId);
        await on.tripDecisions.decide(
          dispatcher,
          submitted.tripId,
          newId(),
          review.version,
          {
            decision: "accept",
            proposalId: null,
            factRevisionId: review.data.factRevisionId,
            reviewedRevisionId: submitted.currentRevision.id,
            reason: "Fictional compatible type approval",
          },
          true,
        );
        expect((await credit(submitted.tripId))?.credited).toBe(true);
      } else {
        expect(evidence?.reasonCodes).toContain("trailer_context_conflict");
        expect((await state(submitted.tripId))?.decision).toBe("pending_review");
        expect(await credit(submitted.tripId)).toBeUndefined();
      }
    }
  } finally {
    await configureFirstLevel({ massMaxKg: "20000" });
  }
});

test("typed allowances accept original body variants and typed manual facts, preserve history and fence reclassification", async () => {
  const types = (await catalogs.trailerTypes(director, { game: "ets2", limit: 100 })).items;
  const box = types.find((row) => row.code === "dryvan")!,
    cold = types.find((row) => row.code === "refrigerated")!;
  const variants = await Promise.all(
    ["a", "b", "unclassified"].map((suffix) =>
      catalogs.create(director, "trailers", newId(), {
        game: "ets2",
        code: `_typed_fiction_${suffix}`,
        nameEn: "Fictional body",
        ...(suffix === "unclassified" ? {} : { trailerTypeId: box.id }),
      }),
    ),
  );
  await configureFirstLevel({ trailers: { basis: "type", mode: "selected", typeIds: [box.id] } });
  try {
    const accepted = [];
    for (const variant of variants.slice(0, 2)) {
      const p = payload();
      p.snapshot.trailers.items[0]!.bodyType = { available: true, value: variant.code };
      const received = await receive(p);
      accepted.push(received);
      expect((await state(received.tripId))?.decision).toBe("accepted");
      expect((await credit(received.tripId))?.credited).toBe(true);
      expect((await receive(p)).duplicate).toBe(true);
      const evidence = await unit.run((tx) =>
        tripsService.sourceEvidenceInTransaction(tx, received.sourceRecordId),
      );
      expect(evidence?.trailers.items[0]).toMatchObject({
        status: "known",
        value: { entityId: variant.id },
      });
    }
    const unknown = payload();
    unknown.snapshot.trailers.items[0]!.bodyType = { available: true, value: variants[2]!.code };
    expect((await state((await receive(unknown)).tripId))?.decision).toBe("pending_review");
    ids.set("semantic_box", box.id);
    const r = await report(owner, manual, { trailerType: "semantic_box" });
    const review = await service.review(dispatcher, r.tripId);
    expect(review.data.acceptance.mode).toBe("ordinary");
    const [stored] = await control.query<RowDataPacket[]>(
      "SELECT trailer_id, CAST(trailer_type_id AS CHAR) type FROM trip_fact_trailers WHERE trip_fact_id=(SELECT current_fact_id FROM trips WHERE id=?)",
      [r.tripId],
    );
    expect(stored[0]).toMatchObject({ trailer_id: null, type: box.id });
    await service.decide(dispatcher, r.tripId, newId(), review.version, {
      decision: "accept",
      reviewedRevisionId: review.data.trip.manualRevision!.id,
      factRevisionId: review.data.factRevisionId,
      proposalId: null,
      reason: "Fictional typed report",
    });
    expect((await state(r.tripId))?.decision).toBe("accepted");
    expect((await credit(r.tripId))?.credited).toBe(true);
    // Accepted telemetry is final; the accepted typed report takes a driver correction.
    const proposal = await correct(
      r.tripId,
      { trailerTypeId: box.id },
      owner,
      r.currentRevision.fields.evidenceIds,
      "Fictional semantic correction",
    );
    const proposalView = await service.getProposal(dispatcher, r.tripId, proposal.data.id);
    await decideProposal(deputy, r.tripId, proposal.data.id, newId(), proposalView.version, {
      decision: "approve",
      reviewedRevisionId: proposalView.data.revisionId,
      reason: "Fictional typed correction approval",
    });
    ids.set("unclassified_semantic_body", variants[2]!.id);
    const held = await report(owner, manual, { trailerType: "unclassified_semantic_body" });
    const before = await service.review(dispatcher, held.tripId);
    await catalogs.patch(director, "trailers", variants[2]!.id, newId(), { trailerTypeId: box.id });
    const after = await service.review(dispatcher, held.tripId);
    expect(after.data.acceptance.mode).toBe("ordinary");
    expect(after.version).toBeGreaterThan(before.version);
    await expect(
      service.decide(dispatcher, held.tripId, newId(), before.version, {
        decision: "accept",
        reviewedRevisionId: before.data.trip.manualRevision!.id,
        factRevisionId: before.data.factRevisionId,
        proposalId: null,
        reason: "Fictional stale type review",
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    // A correction changes future comparisons, while the accepted decision keeps its map.
    await catalogs.patch(director, "trailers", variants[1]!.id, newId(), {
      trailerTypeId: cold.id,
    });
    const wrong = payload();
    wrong.snapshot.trailers.items[0]!.bodyType = { available: true, value: variants[1]!.code };
    expect((await state((await receive(wrong)).tripId))?.decision).toBe("rejected");
    expect((await state(accepted[1]!.tripId))?.decision).toBe("accepted");
    expect(
      (await service.review(dispatcher, accepted[1]!.tripId)).data.qualificationCheck,
    ).toMatchObject({ basis: "decision", outcome: "pass" });
  } finally {
    await configureFirstLevel({ massMaxKg: "20000" });
  }
});

test("grouped body variants pass actual ingestion and acceptance while unknown bodies and different groups stay distinct", async () => {
  const a = await catalogs.create(director, "trailers", newId(), {
    game: "ets2",
    code: "_group_fiction_a",
    nameEn: "Fictional common transporter",
    commonTrailer: "trailer.fiction_common",
  });
  const b = await catalogs.create(director, "trailers", newId(), {
    game: "ets2",
    code: "_group_fiction_b",
    nameEn: "Fictional common transporter",
    commonTrailer: "trailer.fiction_common",
  });
  await configureFirstLevel({ trailers: { mode: "selected", typeIds: [a.id] } });
  try {
    const p = payload();
    const first = p.snapshot.trailers.items[0]!;
    first.bodyType = { available: true, value: b.code };
    // A different model ID cannot override the body-type recognition policy.
    first.id = { available: true, value: "trailer.fiction_other_model" };
    const received = await receive(p);
    expect((await state(received.tripId))?.decision).toBe("accepted");
    expect((await credit(received.tripId))?.credited).toBe(true);
    expect((await receive(p)).duplicate).toBe(true);
    const [stored] = await control.query<RowDataPacket[]>(
      "SELECT qualification_snapshot snapshot FROM trip_decisions WHERE trip_id=?",
      [received.tripId],
    );
    const raw = stored[0]?.snapshot;
    const snapshot = typeof raw === "string" ? JSON.parse(raw) : raw;
    expect(snapshot.trailerGroups[a.id]).toBe(snapshot.trailerGroups[b.id]);
    expect(
      snapshot.rules.find((rule: { rule: string }) => rule.rule === "trailer_types"),
    ).toMatchObject({ result: "pass", allowedIds: [a.id], observedIds: [b.id] });

    // Sharing an allowance never hides a real mid-trip configuration change.
    const who = await member(),
      opened = payload("started");
    opened.snapshot.recordingCompleteness = "complete";
    opened.snapshot.trailers.items[0]!.bodyType = { available: true, value: a.code };
    const stream = await receive(opened, who);
    const next = structuredClone(opened);
    next.eventId = newId();
    next.revision = 2;
    measured(next, 15000, 12.5);
    next.snapshot.trailers.items[0]!.bodyType = { available: true, value: b.code };
    const changedStream = await receive(next, who);
    const held = await unit.run((tx) =>
      tripsService.sourceEvidenceInTransaction(tx, changedStream.sourceRecordId),
    );
    expect(held?.reasonCodes).toContain("trailer_context_conflict");
    expect((await state(stream.tripId))?.decision).toBe("pending_review");

    // A later explicit membership correction changes future checks, never a saved decision.
    const file = Buffer.from(`game,code,common_trailer\nets2,${b.code},trailer.fiction_other\n`);
    const preview = await catalogs.previewImport(director, "trailers", file);
    await catalogs.applyImport(director, "trailers", file, newId(), preview.token as string);
    const changed = payload();
    changed.snapshot.trailers.items[0]!.bodyType = { available: true, value: b.code };
    expect((await state((await receive(changed)).tripId))?.decision).toBe("rejected");
    expect((await state(received.tripId))?.decision).toBe("accepted");
    expect(
      (await service.review(dispatcher, received.tripId)).data.qualificationCheck,
    ).toMatchObject({ basis: "decision", outcome: "pass" });

    const unknown = payload();
    unknown.snapshot.trailers.items[0]!.bodyType = {
      available: true,
      value: "_group_fiction_unknown",
    };
    unknown.snapshot.trailers.items[0]!.id = { available: true, value: a.code };
    expect((await state((await receive(unknown)).tripId))?.decision).toBe("pending_review");
  } finally {
    await configureFirstLevel({ massMaxKg: "20000" });
  }
});

test("regrouping uses current RR reads and fences old reviews and derived-trailer proposals", async () => {
  const a = await catalogs.create(director, "trailers", newId(), {
    game: "ets2",
    code: "_fence_fiction_a",
    nameEn: "Fictional fenced transporter",
    commonTrailer: "trailer.fiction_fenced",
  });
  const b = await catalogs.create(director, "trailers", newId(), {
    game: "ets2",
    code: "_fence_fiction_b",
    nameEn: "Fictional fenced transporter",
    commonTrailer: "trailer.fiction_fenced",
  });
  ids.set(b.code, b.id);
  await configureFirstLevel({ trailers: { mode: "selected", typeIds: [a.id] } });
  let resume!: () => void;
  let response: Promise<{ data: S["Review"]; version: number }> | undefined;
  try {
    const manualTrip = await report(owner, manual, { trailerType: b.code });
    const before = await service.review(dispatcher, manualTrip.tripId);
    expect(before.data.acceptance.mode).toBe("ordinary");
    // Accepted reports observing A take driver corrections to the grouped B (VTC-169).
    ids.set(a.code, a.id);
    const allowedTrip = await report(owner, manual, { trailerType: a.code });
    await decide(allowedTrip.tripId);
    const allowedProposal = await correct(
      allowedTrip.tripId,
      { trailerTypeId: b.id },
      owner,
      allowedTrip.currentRevision.fields.evidenceIds,
      "Fictional unchanged grouped correction",
    );
    const allowedView = await service.getProposal(
      dispatcher,
      allowedTrip.tripId,
      allowedProposal.data.id,
    );
    expect(
      (
        await decideProposal(
          deputy,
          allowedTrip.tripId,
          allowedView.data.id,
          newId(),
          allowedView.version,
          {
            decision: "approve",
            reviewedRevisionId: allowedView.data.revisionId,
            reason: "Fictional current grouped approval",
          },
        )
      ).data,
    ).toMatchObject({ outcome: "accepted" });
    const accepted = await report(owner, manual, { trailerType: a.code });
    await decide(accepted.tripId);
    const credited = await credit(accepted.tripId);
    const proposed = await correct(
      accepted.tripId,
      { trailerTypeId: b.id },
      owner,
      accepted.currentRevision.fields.evidenceIds,
      "Fictional proposed body variant",
    );
    const proposalView = await service.getProposal(dispatcher, accepted.tripId, proposed.data.id);
    let ready!: () => void,
      gate = true;
    const discovered = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const proceed = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const observed = createTripDecisions(
      unit,
      service.config,
      {
        identity,
        qualifications,
        manual,
        events,
        trips: {
          ...tripsService,
          contributions: {
            ...tripsService.contributions,
            owners: async (tx, selected) => {
              // This real nonlocking ownership query establishes the old RR snapshot.
              const result = await tripsService.contributions.owners(tx, selected);
              if (gate && selected.includes(manualTrip.tripId)) {
                gate = false;
                ready();
                await proceed;
              }
              return result;
            },
          },
        },
      },
      now,
    );
    response = observed.review(dispatcher, manualTrip.tripId);
    await Promise.race([
      discovered,
      response.then(() => {
        throw new Error("SYNTHETIC_GROUPING_RENDEZVOUS_NOT_REACHED");
      }),
    ]);
    const file = Buffer.from(`game,code,common_trailer\nets2,${b.code},trailer.fiction_removed\n`);
    const preview = await catalogs.previewImport(director, "trailers", file);
    await catalogs.applyImport(director, "trailers", file, newId(), preview.token as string);
    resume();
    const current = await response;
    expect(
      current.data.qualificationCheck?.rules.find((rule) => rule.rule === "trailer_types"),
    ).toMatchObject({ result: "fail" });
    expect(current.data.acceptance.mode).toBe("over_limits");
    expect(current.version).toBeGreaterThan(before.version);
    await expect(
      service.decide(dispatcher, manualTrip.tripId, newId(), before.version, {
        decision: "accept",
        reviewedRevisionId: before.data.trip.manualRevision!.id,
        factRevisionId: before.data.factRevisionId,
        proposalId: null,
        reason: "Fictional stale approval",
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    // The accepted report still observes A, so only the proposed derived B changed grouping.
    await expect(
      decideProposal(deputy, accepted.tripId, proposalView.data.id, newId(), proposalView.version, {
        decision: "approve",
        reviewedRevisionId: proposalView.data.revisionId,
        reason: "Fictional stale derived approval",
      }),
    ).rejects.toMatchObject({ statusCode: 409, publicCode: "VERSION_CONFLICT" });
    expect(await credit(accepted.tripId)).toEqual(credited);
    expect((await state(accepted.tripId))?.decision).toBe("accepted");
    expect(await credit(manualTrip.tripId)).toBeUndefined();
  } finally {
    resume?.();
    await response?.catch(() => undefined);
    await configureFirstLevel({ massMaxKg: "20000" });
  }
});
