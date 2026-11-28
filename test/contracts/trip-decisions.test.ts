import { newId } from "@vtc/db";
import { expect, test } from "vitest";
import { createSchemaValidator } from "../../apps/api/src/platform/http/schemas.ts";
import {
  tripDecisionEvent,
  tripProposalReviewedEvent,
} from "../../apps/api/src/platform/outbox/events.ts";

const validate = createSchemaValidator();
test("decision events contain only registered references and monotonic contribution version", () => {
  const e = {
    eventId: newId(),
    type: "trip.decision_changed",
    schemaVersion: 1,
    aggregate: { kind: "trip", id: newId(), version: 2 },
    occurredAt: "2026-10-22T12:00:00.000Z",
    correlationId: newId(),
    causationId: null,
    data: { decisionId: newId(), contributionVersion: 1 },
  };
  expect(tripDecisionEvent(e)).toEqual(e);
  expect(() => tripDecisionEvent({ ...e, data: { ...e.data, reason: "private" } })).toThrow();
  expect(() => tripDecisionEvent({ ...e, data: { ...e.data, contributionVersion: 0 } })).toThrow();
});
test("driver correction and proposal contracts reject manual dates and incomplete reviewed revisions", () => {
  const correction = validate.compile({ $ref: "urn:vtc:browser:v1#/$defs/TripCorrectionInput" }),
    review = validate.compile({ $ref: "urn:vtc:browser:v1#/$defs/ProposalDecisionInput" });
  expect(
    correction({ reason: "Fictional correction", evidenceIds: [], actualDistanceM: "100" }),
  ).toBe(true);
  expect(
    correction({ reason: "Fictional correction", evidenceIds: [], tripDate: "2026-10-22" }),
  ).toBe(false);
  expect(review({ decision: "approve", reason: "Reviewed" })).toBe(false);
});

test("proposal-decision response preserves terminal fixtures and uses the actual proposal for pre-first-decision rejection", async () => {
  const { readFileSync } = await import("node:fs"),
    examples = JSON.parse(
      readFileSync(
        new URL("../../docs/contracts/dashboard/examples.json", import.meta.url),
        "utf8",
      ),
    ),
    check = validate.compile({ $ref: "urn:vtc:browser:v1#/$defs/EnvelopeTripProposalDecision" });
  for (const id of [
    "decideTripProposal:success",
    "decideTripProposal:reject-before-first-decision",
  ])
    expect(check(examples.cases.find((c: { id: string }) => c.id === id).response)).toBe(true);
  const e = {
    eventId: newId(),
    type: "trip.proposal_reviewed",
    schemaVersion: 1,
    aggregate: { kind: "trip", id: newId(), version: 2 },
    occurredAt: "2026-10-22T12:00:00.000Z",
    correlationId: newId(),
    causationId: null,
    data: { proposalId: newId(), reviewedRevisionId: newId() },
  };
  expect(tripProposalReviewedEvent(e)).toEqual(e);
  expect(() =>
    tripProposalReviewedEvent({ ...e, data: { ...e.data, reason: "private" } }),
  ).toThrow();
});

test("optional immutable event-association proposal refs retain old valid fixtures and reject private fields", async () => {
  const { readFileSync } = await import("node:fs"),
    examples = JSON.parse(
      readFileSync(
        new URL("../../docs/contracts/dashboard/examples.json", import.meta.url),
        "utf8",
      ),
    );
  const check = validate.compile({ $ref: "urn:vtc:browser:v1#/$defs/EnvelopeTripProposal" });
  const current = examples.cases.find(
    (c: { id: string }) => c.id === "getTripProposal:event-association",
  ).response;
  expect(check(current)).toBe(true);
  expect(
    check(examples.cases.find((c: { id: string }) => c.id === "getTripProposal:success").response),
  ).toBe(true);
  expect(
    check({
      ...current,
      data: {
        ...current.data,
        eventAssociation: { ...current.data.eventAssociation, note: "private" },
      },
    }),
  ).toBe(false);
});

test("driver corrections require a correctable fact and carry no staff-only links (VTC-169)", async () => {
  const { readFileSync } = await import("node:fs"),
    read = (name: string) =>
      JSON.parse(
        readFileSync(new URL(`../../docs/contracts/dashboard/${name}`, import.meta.url), "utf8"),
      ),
    spec = read("openapi.json"),
    examples = read("examples.json"),
    example = (id: string) => examples.cases.find((c: { id: string }) => c.id === id);
  const correction = validate.compile({ $ref: "urn:vtc:browser:v1#/$defs/TripCorrectionInput" });
  const basic = { reason: "Fictional driver correction", evidenceIds: [] };
  expect(correction(basic)).toBe(false);
  expect(correction({ ...basic, actualDistanceM: "100" })).toBe(true);
  expect(correction({ ...basic, evidenceIds: [newId()], cargoMassKg: "18000" })).toBe(true);
  for (const extra of [{ correctionRequestId: newId() }, { qualificationAssignmentId: newId() }])
    expect(correction({ ...basic, actualDistanceM: "100", ...extra })).toBe(false);
  expect(correction({ ...basic, actualDistanceM: "100", reason: "" })).toBe(false);
  // Staff resolutions and the text-only request command are removed; their reads stay.
  const paths = spec.paths as Record<string, Record<string, unknown>>;
  expect(paths["/api/v1/trips/{tripId}/resolution-proposals"]).toBeUndefined();
  expect(Object.keys(paths["/api/v1/trips/{tripId}/correction-requests"] ?? {})).toEqual(["get"]);
  expect(spec.components.schemas.ResolutionInput).toBeUndefined();
  const route = paths["/api/v1/trips/{tripId}/corrections"]?.post as Record<string, unknown>;
  expect(route).toMatchObject({
    operationId: "proposeTripCorrection",
    "x-capability": "trips.submit_own",
  });
  const result = validate.compile({ $ref: "urn:vtc:browser:v1#/$defs/EnvelopeCommandResult" });
  for (const id of ["proposeTripCorrection:success", "proposeTripCorrection:with-screenshot"]) {
    expect(correction(example(id).request), id).toBe(true);
    expect(result(example(id).response), id).toBe(true);
  }
  expect(example("proposeTripCorrection:with-screenshot").request.evidenceIds).toHaveLength(1);
});

test("return for fixes is an optional reject-only flag and proposal declines can decide the trip", async () => {
  const { readFileSync } = await import("node:fs"),
    examples = JSON.parse(
      readFileSync(
        new URL("../../docs/contracts/dashboard/examples.json", import.meta.url),
        "utf8",
      ),
    ),
    example = (id: string) => examples.cases.find((c: { id: string }) => c.id === id),
    compile = (name: string) => validate.compile({ $ref: `urn:vtc:browser:v1#/$defs/${name}` });
  const direct = compile("DecisionInput"),
    staged = compile("TripStage3DecisionInput"),
    proposal = compile("ProposalDecisionInput"),
    decision = compile("EnvelopeDecision");
  const body = {
    decision: "reject",
    reviewedRevisionId: newId(),
    factRevisionId: newId(),
    proposalId: null,
    reason: "Fictional return",
  };
  for (const returnForFixes of [true, false])
    expect(direct({ ...body, returnForFixes })).toBe(true);
  for (const returnForFixes of ["true", 1, null])
    expect(direct({ ...body, returnForFixes })).toBe(false);
  const returned = example("decideTrip:return-for-fixes");
  expect(direct(returned.request)).toBe(true);
  expect(returned.request.returnForFixes).toBe(true);
  expect(decision(returned.response)).toBe(true);
  expect(returned.response.data.reasonCodes).toContain("returned_for_fixes");
  const stage3 = example("decideTrip:stage-3-return-for-fixes");
  expect(staged(stage3.request)).toBe(true);
  expect(stage3.request.returnForFixes).toBe(true);
  const review = { decision: "reject", reviewedRevisionId: newId(), reason: "Fictional" };
  for (const tripDecision of ["returned_for_fixes", "rejected"])
    expect(proposal({ ...review, tripDecision })).toBe(true);
  expect(proposal({ ...review, tripDecision: "accepted" })).toBe(false);
  expect(proposal(example("decideTripProposal:return-for-fixes").request)).toBe(true);
});

test("over-limit acceptance input, decision marker, review details and queue filters are strict", async () => {
  const { readFileSync } = await import("node:fs"),
    read = (name: string) =>
      JSON.parse(
        readFileSync(new URL(`../../docs/contracts/dashboard/${name}`, import.meta.url), "utf8"),
      ),
    examples = read("examples.json"),
    spec = read("openapi.json"),
    example = (id: string) => examples.cases.find((c: { id: string }) => c.id === id),
    compile = (name: string) => validate.compile({ $ref: `urn:vtc:browser:v1#/$defs/${name}` });
  const input = compile("DecisionInput"),
    body = {
      decision: "accept",
      reviewedRevisionId: newId(),
      factRevisionId: newId(),
      proposalId: null,
      reason: "Fictional over-limit review",
    };
  expect(input(body)).toBe(true);
  for (const confirmOverLimits of [true, false])
    expect(input({ ...body, confirmOverLimits })).toBe(true);
  for (const confirmOverLimits of ["true", 1, null])
    expect(input({ ...body, confirmOverLimits })).toBe(false);
  expect(input({ ...body, overrideLimits: true })).toBe(false);
  expect(example("decideTrip:accepted-over-limits").request.confirmOverLimits).toBe(true);

  const decision = compile("EnvelopeDecision");
  for (const id of ["decideTrip:success", "decideTrip:accepted-over-limits"])
    expect(decision(example(id).response), id).toBe(true);
  const marked = example("decideTrip:accepted-over-limits").response;
  expect(marked.data).toMatchObject({
    outcome: "accepted",
    acceptedOverLimits: true,
    reviewer: { id: marked.data.reviewerId, roles: ["dispatcher"] },
    reasonCodes: ["qualification_cargo_mass", "accepted_over_limits"],
  });
  for (const field of ["reviewer", "acceptedOverLimits"]) {
    const { [field]: _omitted, ...rest } = marked.data;
    expect(decision({ ...marked, data: rest }), field).toBe(false);
  }
  expect(decision({ ...marked, data: { ...marked.data, reviewer: { id: newId() } } })).toBe(false);

  const review = compile("EnvelopeReview");
  for (const id of ["getTripReview:success", "getTripReview:over-limits"])
    expect(review(example(id).response), id).toBe(true);
  const detail = example("getTripReview:over-limits").response,
    rule = detail.data.qualificationCheck.rules[0];
  expect(detail.data.acceptance).toEqual({ mode: "over_limits", blockedReasonCodes: [] });
  for (const field of ["qualificationCheck", "acceptance"]) {
    const { [field]: _omitted, ...rest } = detail.data;
    expect(review({ ...detail, data: rest }), field).toBe(false);
  }
  const withRule = (patch: object) => ({
    ...detail,
    data: {
      ...detail.data,
      qualificationCheck: { ...detail.data.qualificationCheck, rules: [{ ...rule, ...patch }] },
    },
  });
  expect(review(withRule({ observedKg: null, maxKg: null }))).toBe(true);
  expect(review(withRule({ observedKg: 21000 }))).toBe(false);
  expect(review(withRule({ observedKg: "-1" }))).toBe(false);
  expect(review(withRule({ entityIds: [newId()] }))).toBe(false);
  expect(review(withRule({ result: "waived" }))).toBe(false);
  expect(
    review({
      ...detail,
      data: { ...detail.data, acceptance: { mode: "forced", blockedReasonCodes: [] } },
    }),
  ).toBe(false);

  const page = compile("EnvelopeListTripSummary"),
    queue = example("listTrips:review-queue").response;
  expect(page(queue)).toBe(true);
  expect(page(example("listTrips:success").response)).toBe(true);
  const item = queue.data.items[0];
  expect(
    page({
      ...queue,
      data: { ...queue.data, items: [{ ...item, review: { ...item.review, hold: "true" } }] },
    }),
  ).toBe(false);
  expect(
    page({
      ...queue,
      data: { ...queue.data, items: [{ ...item, review: { ...item.review, note: "private" } }] },
    }),
  ).toBe(false);
  expect(compile("EnvelopeTripView")(example("getTrip:resubmitted-with-history").response)).toBe(
    true,
  );
  const parameters = Object.fromEntries(
    spec.paths["/api/v1/trips"].get.parameters
      .filter((p: { name?: string }) => p.name)
      .map((p: { name: string; schema: unknown }) => [p.name, p.schema]),
  );
  expect(parameters.hold).toEqual({ type: "boolean" });
  expect(parameters.order).toEqual({
    type: "string",
    enum: ["asc", "desc", "completion_asc", "completion_desc"],
    default: "desc",
  });
});

test("Stage 3 direct acceptance may omit its reason, while return and proposal decisions require text", () => {
  const stage = validate.compile({ $ref: "urn:vtc:browser:v1#/$defs/TripStage3DecisionInput" });
  const legacy = validate.compile({ $ref: "urn:vtc:browser:v1#/$defs/DecisionInput" });
  const accept = {
    decision: "accept",
    reviewedRevisionId: newId(),
    factRevisionId: newId(),
    proposalId: null,
  };
  expect(stage(accept)).toBe(true);
  expect(legacy(accept)).toBe(false);
  for (const reason of ["", " \t\n"]) expect(stage({ ...accept, reason })).toBe(true);
  expect(stage({ ...accept, confirmOverLimits: true })).toBe(true);
  expect(stage({ ...accept, reason: null })).toBe(false);
  expect(stage({ ...accept, privateMetadata: true })).toBe(false);

  const returned = { ...accept, decision: "reject" };
  const proposal = { ...accept, proposalId: newId() };
  for (const input of [returned, proposal, { ...proposal, decision: "reject" }]) {
    expect(stage(input)).toBe(false);
    expect(stage({ ...input, reason: "   " })).toBe(false);
    expect(stage({ ...input, reason: "Fictional review comment" })).toBe(true);
    expect(stage({ ...input, reason: "Fictional review comment", confirmOverLimits: true })).toBe(
      false,
    );
  }
});

test("Stage 3 review compares independently present manual and telemetry sources", async () => {
  const { readFileSync } = await import("node:fs");
  const examples = JSON.parse(
    readFileSync(new URL("../../docs/contracts/dashboard/examples.json", import.meta.url), "utf8"),
  );
  const review = validate.compile({ $ref: "urn:vtc:browser:v1#/$defs/TripStage3ReviewEnvelope" });
  for (const kind of ["manual", "telemetry", "mixed"]) {
    const response = examples.cases.find(
      (c: { id: string }) => c.id === `getTripReview:stage-3-${kind}`,
    ).response;
    const { sources } = response.data;
    expect(Boolean(sources.manual)).toBe(kind !== "telemetry");
    expect(Boolean(sources.telemetry)).toBe(kind !== "manual");
    expect(review(response)).toBe(true);
    expect(
      review({ ...response, data: { ...response.data, sources: { ...sources, rawPayload: {} } } }),
    ).toBe(false);
    if (sources.telemetry) {
      const { normalizedFacts, facts } = sources.telemetry;
      expect(normalizedFacts.provider).toBe("ets2telemetry");
      expect(normalizedFacts.plannedDistanceM).toBeNull();
      expect(facts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            field: "actual_distance",
            evidenceRecordId: normalizedFacts.sourceRecordId,
          }),
        ]),
      );
      const {
        acceptance,
        effectiveFacts,
        evaluation,
        factRevisionId,
        qualificationCheck,
        summary,
      } = response.data;
      expect(evaluation.factRevisionId).toBe(factRevisionId);
      expect(effectiveFacts.factRevisionId).toBe(factRevisionId);
      expect(qualificationCheck).toMatchObject({
        status: "no_level",
        reasonCode: "qualification_level_unknown",
      });
      if (kind === "mixed") {
        expect(effectiveFacts.provider).toBe("manual");
        expect(evaluation.attributionBasis).toBe("manual_confirmation");
        expect(evaluation.reportingAt).toBe(evaluation.attributionAt);
        expect(acceptance).toEqual({
          mode: "unavailable",
          blockedReasonCodes: ["cargo_unknown", "qualification_level_unknown"],
        });
        expect(normalizedFacts.factRevisionId).not.toBe(
          response.data.effectiveFacts.factRevisionId,
        );
        expect(normalizedFacts.actualDistanceM).not.toBe(
          sources.manual.manualRevision.fields.actualDistanceM,
        );
        expect(normalizedFacts.destination.entityId).not.toBe(
          sources.manual.manualRevision.fields.destination.entityId,
        );
        expect(normalizedFacts.cargoDamagePercent).toBe(0);
      } else {
        expect(normalizedFacts.cargoDamagePercent).toBeNull();
        expect(evaluation.factRevisionId).toBe(normalizedFacts.factRevisionId);
        expect(evaluation.attributionAt).toBe(normalizedFacts.actualStartAt);
        expect(evaluation.reportingAt).toBe(normalizedFacts.actualCompletedAt);
        expect(evaluation.reportingAt).toBe(summary.reportingAt);
        expect(acceptance).toEqual({
          mode: "unavailable",
          blockedReasonCodes: ["qualification_level_unknown"],
        });
      }
      const normalized = validate.compile({
        $ref: "urn:vtc:browser:v1#/$defs/TripStage3TelemetryNormalizedFacts",
      });
      for (const patch of [
        { provider: "manual" },
        { sourceRecordId: "raw-provider-id" },
        { origin: { ...normalizedFacts.origin, rawPayload: {} } },
        { cargoDamagePercent: -1 },
        { cargoDamagePercent: 101 },
        { cargoDamagePercent: "10" },
        { originCompanyId: newId() },
        { rawPayload: {} },
      ])
        expect(normalized({ ...normalizedFacts, ...patch })).toBe(false);
      const checkSource = validate.compile({
        $ref: "urn:vtc:browser:v1#/$defs/TripStage3TelemetryReview",
      });
      expect(checkSource({ facts })).toBe(false);
      expect(
        review({
          ...response,
          data: {
            ...response.data,
            sources: { ...sources, telemetry: { ...sources.telemetry, rawPayload: {} } },
          },
        }),
      ).toBe(false);
    }
  }
});

type Row = Record<string, unknown>;
type StageTrip = Row & {
  sources: Row[];
  qualificationCheck: Row & { rules: [Row, Row, Row & { allowed: Row[] }, Row, Row] };
  effectiveFacts: Row & { originCompany: Row };
};
test("the author's Stage 4 trip view adds safe sources, rule values, damage and companies only", async () => {
  const { readFileSync } = await import("node:fs");
  const cases = JSON.parse(
    readFileSync(new URL("../../docs/contracts/dashboard/examples.json", import.meta.url), "utf8"),
  ).cases as { id: string; response: { data: Record<string, unknown> } }[];
  const data = (id: string) => {
    const found = cases.find((item) => item.id === id);
    if (!found) throw new Error(`MISSING_FIXTURE ${id}`);
    return structuredClone(found.response.data) as StageTrip;
  };
  const trip = validate.compile({ $ref: "urn:vtc:browser:v1#/$defs/TripPrivate" });
  const telemetry = data("getTrip:stage-4-private-telemetry");
  const manual = data("getTrip:stage-4-private-manual-unresolved");
  expect(trip(telemetry)).toBe(true);
  expect(trip(manual)).toBe(true);
  const { sources, qualificationCheck, ...legacy } = telemetry;
  const { cargoDamagePercent, originCompany, destinationCompany, ...legacyFacts } =
    telemetry.effectiveFacts;
  expect(
    [sources, qualificationCheck, cargoDamagePercent, originCompany, destinationCompany].every(
      (value) => value !== undefined,
    ),
  ).toBe(true);
  expect(trip({ ...legacy, effectiveFacts: legacyFacts })).toBe(true);
  expect(trip({ ...telemetry, qualificationCheck: null })).toBe(true);
  expect(trip({ ...telemetry, sources: [] })).toBe(true);
  // The event link stays the existing summary.event field.
  expect(trip({ ...telemetry, event: { id: newId(), title: "Fictional Convoy" } })).toBe(false);

  const [telemetrySource, manualSource] = sources;
  const [mass, , trailers, adr] = qualificationCheck.rules;
  const mutations: [string, Row][] = [
    ["three sources", { ...telemetry, sources: [...sources, manualSource] }],
    [
      "reviewer confidence",
      { ...telemetry, sources: [{ ...telemetrySource, confidence: "high" }] },
    ],
    ["candidate id", { ...telemetry, sources: [{ ...manualSource, candidateId: newId() }] }],
    ["source state", { ...telemetry, sources: [{ ...telemetrySource, state: "accepted" }] }],
    ["acceptance", { ...telemetry, qualificationCheck: { ...qualificationCheck, acceptance: {} } }],
    ["canDecide", { ...telemetry, qualificationCheck: { ...qualificationCheck, canDecide: true } }],
    [
      "blocked reasons",
      { ...telemetry, qualificationCheck: { ...qualificationCheck, blockedReasonCodes: ["x"] } },
    ],
    [
      "mass variant with trailers",
      {
        ...telemetry,
        qualificationCheck: {
          ...qualificationCheck,
          rules: [{ ...mass, allowed: trailers.allowed }],
        },
      },
    ],
    [
      "trailer variant labelled adr",
      {
        ...telemetry,
        qualificationCheck: {
          ...qualificationCheck,
          rules: [{ ...trailers, rule: "adr" }],
        },
      },
    ],
    [
      "101 trailer labels",
      {
        ...telemetry,
        qualificationCheck: {
          ...qualificationCheck,
          rules: [
            {
              ...trailers,
              allowed: Array.from({ length: 101 }, () => trailers.allowed[0]),
            },
          ],
        },
      },
    ],
    [
      "unknown adr class",
      {
        ...telemetry,
        qualificationCheck: { ...qualificationCheck, rules: [{ ...adr, observed: "5" }] },
      },
    ],
    [
      "unknown rule type",
      {
        ...telemetry,
        qualificationCheck: { ...qualificationCheck, rules: [{ ...mass, rule: "max_length" }] },
      },
    ],
    [
      "damage above 100",
      { ...telemetry, effectiveFacts: { ...telemetry.effectiveFacts, cargoDamagePercent: 100.5 } },
    ],
    [
      "unresolved company with an id",
      {
        ...telemetry,
        effectiveFacts: {
          ...telemetry.effectiveFacts,
          originCompany: { state: "unresolved", code: null, companyId: newId() },
        },
      },
    ],
    [
      "resolved company without depot",
      {
        ...telemetry,
        effectiveFacts: {
          ...telemetry.effectiveFacts,
          originCompany: { ...originCompany, depotId: undefined },
        },
      },
    ],
    ["reviewer decision note", { ...telemetry, reviewerNote: "Fictional private note" }],
  ];
  for (const [label, value] of mutations) expect(trip(value), label).toBe(false);
});
test("review acceptance may state what a direct accept confirms (VTC-173)", async () => {
  const { readFileSync } = await import("node:fs");
  const examples = JSON.parse(
    readFileSync(new URL("../../docs/contracts/dashboard/examples.json", import.meta.url), "utf8"),
  );
  const example = (id: string) => examples.cases.find((c: { id: string }) => c.id === id).response;
  const confirmation = {
    reasonCodes: ["recording_not_supported", "whole_trip_distance_unknown"],
    creditedDistanceM: "362577.1484375",
    actualStartAt: "2026-10-21T10:00:00.000Z",
    actualCompletedAt: "2026-10-21T14:30:00.000Z",
  };
  for (const [schema, id] of [
    ["EnvelopeReview", "getTripReview:success"],
    ["TripStage3ReviewEnvelope", "getTripReview:stage-3-telemetry"],
  ] as const) {
    const check = validate.compile({ $ref: `urn:vtc:browser:v1#/$defs/${schema}` });
    const response = example(id);
    const withConfirmation = (value: unknown) => ({
      ...response,
      data: {
        ...response.data,
        acceptance: { mode: "ordinary", blockedReasonCodes: [], confirmation: value },
      },
    });
    expect(check(response), id).toBe(true);
    expect(response.data.acceptance.confirmation).toBeUndefined();
    expect(check(withConfirmation(confirmation)), id).toBe(true);
    const mutations: [string, unknown][] = [
      ["extra property", { ...confirmation, confirmOverLimits: true }],
      ["raw decimal spelling", { ...confirmation, creditedDistanceM: "362577.10" }],
      ["negative distance", { ...confirmation, creditedDistanceM: "-1" }],
      ["numeric distance", { ...confirmation, creditedDistanceM: 362577 }],
      ["no reason codes", { ...confirmation, reasonCodes: [] }],
      ["missing start", { ...confirmation, actualStartAt: undefined }],
      ["time without milliseconds", { ...confirmation, actualCompletedAt: "2026-10-21T14:30:00Z" }],
    ];
    for (const [label, value] of mutations)
      expect(check(withConfirmation(JSON.parse(JSON.stringify(value)))), label).toBe(false);
  }
});
