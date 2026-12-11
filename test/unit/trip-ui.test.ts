import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import {
  formatTripRevenue,
  lifetimeDistance,
  roundedTripDistanceM,
  tripListFilters,
  tripListTimestamp,
  tripPeriodBounds,
  tripSearch,
} from "../../apps/web/src/features/trips/list-model.ts";
import { tripTranslations } from "../../apps/web/src/features/trips/translations.ts";
import {
  attemptFor,
  canonicalDecimal,
  filterSearch,
  proposalResult,
  revisionFields,
  schema,
  selectedTrip,
  selectionSearch,
  tripFilters,
  tripSources,
} from "../../apps/web/src/features/trips/transport.ts";
import { savedTimeZone } from "../../apps/web/src/shared/formatting.ts";
import { queryString } from "../../apps/web/src/shared/paging.ts";

const cases = JSON.parse(
  readFileSync(new URL("../../docs/contracts/dashboard/examples.json", import.meta.url), "utf8"),
).cases;

test("journal distance rounds exact metres to whole kilometres without losing large values", () => {
  for (const [metres, rounded] of [
    ["0", "0"],
    ["499.999", "0"],
    ["500", "1000"],
    ["1500", "2000"],
    ["755400", "755000"],
    ["755500", "756000"],
    ["9007199254740993499", "9007199254740993000"],
  ] as const)
    expect(roundedTripDistanceM(metres)).toBe(rounded);
  expect(roundedTripDistanceM(null)).toBeNull();
  // ATS rounds to whole miles; the result stays exact metres of those miles.
  expect(roundedTripDistanceM("250000", "mi")).toBe("249448.32");
  expect(roundedTripDistanceM("804.672", "mi")).toBe("1609.344");
});
test("lifetime distance keeps kilometres and names each game in its own unit", () => {
  const ets2 = { game: "ets2" as const, acceptedTrips: 2, actualDistanceM: "400000" };
  const ats = { game: "ats" as const, acceptedTrips: 1, actualDistanceM: "160934.4" };
  expect(
    lifetimeDistance({ acceptedTrips: 3, actualDistanceM: "560934.4", byGame: [ets2, ats] }, "en"),
  ).toBe("560.9344 km (ETS2 400 km · ATS 100 mi)");
  expect(
    lifetimeDistance({ acceptedTrips: 1, actualDistanceM: "160934.4", byGame: [ats] }, "ru"),
  ).toBe("100 миль");
  expect(lifetimeDistance({ acceptedTrips: 0, actualDistanceM: "0" }, "en")).toBe("0 km");
  // A game without accepted trips adds nothing: the other game's total reads in its own unit.
  expect(
    lifetimeDistance(
      {
        acceptedTrips: 1,
        actualDistanceM: "160934.4",
        byGame: [{ ...ets2, acceptedTrips: 0, actualDistanceM: "0" }, ats],
      },
      "en",
    ),
  ).toBe("100 mi");
});
test("trip revenue uses the reported currency, else the game's own", () => {
  const revenue = (amount: string, currency: string | null = null) => ({ amount, currency });
  expect(formatTripRevenue(revenue("9007199254740993"), "ets2", "en")).toBe(
    "€9,007,199,254,740,993",
  );
  expect(formatTripRevenue(revenue("-1250"), "ats", "en")).toBe("−$1,250");
  expect(formatTripRevenue(revenue("12480"), "ats", "ru").replace(/\s/g, " ")).toBe("12 480 $");
  expect(formatTripRevenue(revenue("0"), "ets2", "ru").replace(/\s/g, " ")).toBe("0 €");
  expect(formatTripRevenue(revenue("12480", "EUR"), "ats", "en")).toBe("€12,480");
  expect(formatTripRevenue(revenue("5", "Credits"), "ets2", "en")).toBe("5 Credits");
});
test("generated trip runtime envelopes accept reviewed fixtures and reject private summary additions", () => {
  const operations: Record<string, Parameters<typeof schema>[0]> = {
    getTrip: "EnvelopeTripView",
    listTrips: "EnvelopeListTripSummary",
    getTripReview: "EnvelopeReview",
    getManualReport: "EnvelopeManualReport",
    getMyManualDraft: "EnvelopeManualDraft",
    getTripProposal: "EnvelopeTripProposal",
    decideTripProposal: "EnvelopeTripProposalDecision",
    listTripReconciliations: "EnvelopeListReconciliation",
    getEvidence: "EnvelopeEvidence",
  };
  for (const fixture of cases) {
    const name = operations[fixture.operationId];
    if (name && fixture.status === 200 && !fixture.operationExtension)
      expect(schema(name).safeParse(fixture.response).success, fixture.id).toBe(true);
  }
  const summary = cases.find((f: { id: string }) => f.id === "getTrip:success").response;
  expect(
    schema("EnvelopeTripView").safeParse({ ...summary, data: { ...summary.data, evidence: [] } })
      .success,
  ).toBe(false);
});
test("URL scope validation cannot grant review or invent unsupported filters", () => {
  expect(
    tripFilters(new URLSearchParams("scope=review&game=ets2&decision=accepted&search=secret")),
  ).toEqual({ scope: "mine", game: "ets2", decision: "accepted", source: undefined });
  // The review queue has its own page and query; the member list never selects the review scope.
  expect(
    tripFilters(new URLSearchParams("scope=review&game=wrong&decision=wrong&source=wrong")),
  ).toEqual({
    scope: "mine",
    game: undefined,
    decision: undefined,
    source: undefined,
  });
});
test("source filter accepts only the contract source kinds and resets paging state", () => {
  const spec = JSON.parse(
    readFileSync(new URL("../../docs/contracts/dashboard/openapi.json", import.meta.url), "utf8"),
  );
  expect([...tripSources]).toEqual(
    spec.components.schemas.TripSummary.properties.sourceKinds.items.enum,
  );
  for (const source of tripSources)
    expect(tripFilters(new URLSearchParams({ source })).source).toBe(source);
  for (const query of ["source=", "source=telemetry", "source=Manual", "source=MANUAL", ""])
    expect(tripFilters(new URLSearchParams(query)).source, query).toBeUndefined();
  // The first repeated value wins, as for the other filters; the request sends exactly one.
  expect(tripFilters(new URLSearchParams("source=manual&source=ets2telemetry")).source).toBe(
    "manual",
  );
  // Company scope keeps the source filter (unlike decision, which the page drops there).
  expect(tripFilters(new URLSearchParams("scope=company&source=ets2telemetry"))).toEqual({
    scope: "company",
    game: undefined,
    decision: undefined,
    source: "ets2telemetry",
  });
  const manual = { scope: "mine", source: "manual" },
    telemetry = { scope: "mine", source: "ets2telemetry" };
  expect(queryString({ ...manual, limit: 25, cursor: null })).toBe(
    "scope=mine&source=manual&limit=25",
  );
  expect(queryString(manual)).not.toBe(queryString(telemetry));
  expect(queryString({ scope: "mine", source: undefined })).toBe("scope=mine");
  const id = "49000000-0000-4000-8000-000000000002";
  expect(
    filterSearch(`?scope=company&game=ats&cursor=c&trip=${id}`, "source", "manual").toString(),
  ).toBe("scope=company&game=ats&source=manual");
  expect(filterSearch("?scope=mine&source=manual&cursor=c", "source", "").toString()).toBe(
    "scope=mine",
  );
  expect(filterSearch("game=ats", "source", "ets2telemetry").toString()).toBe(
    "game=ats&source=ets2telemetry",
  );
});
test("list filters use canonical owners and completion order, and normalize the search", () => {
  const id = "49000000-0000-4000-8000-00000000000a";
  expect(
    tripListFilters(
      new URLSearchParams({
        scope: "company",
        ownerId: id.toUpperCase(),
        decision: "rejected",
        q: " #1046 ",
        order: "completion_asc",
        period: "lastMonth",
      }),
    ),
  ).toMatchObject({
    scope: "company",
    ownerId: id,
    decision: undefined,
    q: "#1046",
    order: "completion_asc",
    period: "lastMonth",
  });
  expect(
    tripListFilters(new URLSearchParams("ownerId=bad&order=asc&period=yesterday")),
  ).toMatchObject({
    scope: "mine",
    ownerId: undefined,
    order: "completion_desc",
    period: undefined,
    q: "",
  });
  expect(
    tripListFilters(new URLSearchParams({ scope: "mine", ownerId: id })).ownerId,
  ).toBeUndefined();
  expect(
    tripListFilters(new URLSearchParams({ scope: "company", ownerId: "not-a-driver" })).ownerId,
  ).toBeUndefined();
  expect(tripSearch(" 1046 ")).toBe("1046");
  expect(tripSearch(` ${"🚛".repeat(129)} `)).toBe("🚛".repeat(128));
});

test("half-open trip periods use the display calendar and both DST offsets", () => {
  const now = new Date("2026-10-30T12:00:00Z");
  expect(tripPeriodBounds("thisMonth", now, "Europe/Warsaw")).toEqual({
    from: "2026-09-30T22:00:00.000Z",
    toExclusive: "2026-10-31T23:00:00.000Z",
  });
  expect(tripPeriodBounds("last7Days", now, "Europe/Warsaw")).toEqual({
    from: "2026-10-23T22:00:00.000Z",
    toExclusive: "2026-10-30T23:00:00.000Z",
  });
  expect(
    tripPeriodBounds("last7Days", new Date("2018-11-10T12:00:00Z"), "America/Sao_Paulo"),
  ).toEqual({
    from: "2018-11-04T03:00:00.000Z",
    toExclusive: "2018-11-11T02:00:00.000Z",
  });
  expect(tripPeriodBounds("lastMonth", now, "Unknown/Zone")).toBeUndefined();
  // The page passes the saved zone with only null resolved, so an unknown one stays unknown.
  expect(tripPeriodBounds("lastMonth", now, savedTimeZone("Unknown/Zone"))).toBeUndefined();
  expect(tripPeriodBounds("thisMonth", now, savedTimeZone("Europe/Warsaw"))).toEqual({
    from: "2026-09-30T22:00:00.000Z",
    toExclusive: "2026-10-31T23:00:00.000Z",
  });
  expect(tripPeriodBounds("thisMonth", now, savedTimeZone(null))).toEqual(
    tripPeriodBounds("thisMonth", now, Intl.DateTimeFormat().resolvedOptions().timeZone),
  );
  expect(tripPeriodBounds("thisMonth", now, savedTimeZone(null))).toBeDefined();
});

test("list dates distinguish completion, staff confirmation and legacy reporting time", () => {
  const sample = cases.find((f: { id: string }) => f.id === "getTrip:success").response.data;
  const at = "2026-10-30T12:00:00Z";
  expect(tripListTimestamp({ ...sample, reportingAt: at, reportingBasis: "unknown" })).toEqual({
    at,
    label: "reportingColumn",
  });
  expect(tripListTimestamp({ ...sample, reportingAt: at, reportingBasis: undefined })).toEqual({
    at,
    label: "reportingColumn",
  });
  expect(
    tripListTimestamp({ ...sample, reportingAt: null, reportingBasis: "actual_completion" }),
  ).toBeNull();
  expect(
    tripListTimestamp({ ...sample, reportingAt: at, reportingBasis: "actual_completion" }),
  ).toEqual({
    at,
    label: null,
  });
  expect(
    tripListTimestamp({ ...sample, reportingAt: at, reportingBasis: "manual_confirmation" }),
  ).toEqual({
    at,
    label: "manual_confirmation",
  });
});

test("side-panel selection accepts only canonical UUIDv4 values and never reaches list filters", () => {
  const id = "49000000-0000-4000-8000-000000000002";
  expect(selectedTrip(new URLSearchParams(`trip=${id}`))).toBe(id);
  for (const value of ["", "nope", "49000000-0000-1000-8000-000000000002", `../${id}`, `${id}/x`])
    expect(selectedTrip(new URLSearchParams({ trip: value }))).toBeNull();
  expect(selectedTrip(new URLSearchParams("scope=company"))).toBeNull();
  expect(tripFilters(new URLSearchParams(`scope=company&game=ats&trip=${id}`))).toEqual(
    tripFilters(new URLSearchParams("scope=company&game=ats")),
  );
  const filters = new URLSearchParams("scope=company&game=ets2&decision=accepted&cursor=c2");
  expect(selectionSearch(filters, id)).toBe(
    `?scope=company&game=ets2&decision=accepted&trip=${id}`,
  );
  expect(selectionSearch(new URLSearchParams(`game=ats&trip=${id}&cursor=c2`), null)).toBe(
    "?game=ats",
  );
  expect(selectionSearch(new URLSearchParams(`trip=${id}`), null)).toBe("");
  expect(filters.get("cursor")).toBe("c2");
});
test("dense list strings exist in both locales and never include mockup-only copy", () => {
  const keys = [
    "scopeLabel",
    "filters",
    "allGames",
    "anyDecision",
    "sourceFilter",
    "anySource",
    "sourceTelemetry",
    "sourceManual",
    "listLabel",
    "timesIn",
    "distance",
    "reportingColumn",
    "outcome",
    "outcomeOpen",
    "details",
    "openFull",
    "closeDetails",
    "noDecisions",
    "historyUnavailable",
  ] as const;
  for (const locale of ["en", "ru"] as const) {
    const strings = tripTranslations[locale];
    for (const key of keys) expect(strings[key], `${locale}.${key}`).toMatch(/\S/);
    expect(strings.timesIn).toContain("{{timezone}}");
    for (const value of Object.values(strings))
      expect(value).not.toMatch(/Достаточно суров|Yukon\?/);
  }
});
test("quantities remain exact including zero and very large values", () => {
  expect(canonicalDecimal("0,000")).toBe("0");
  expect(canonicalDecimal("9007199254740993123.4500")).toBe("9007199254740993123.45");
  for (const v of ["-1", "1e4", "01", "", "NaN"]) expect(canonicalDecimal(v)).toBeUndefined();
});
test("identical uncertain commands retain keys while input target or ETag changes invalidate them", () => {
  const first = attemptFor('["PUT","/draft","v1","same-bytes"]', null);
  expect(attemptFor(first.fingerprint, first)).toBe(first);
  expect(attemptFor("changed-payload", first).key).not.toBe(first.key);
  expect(attemptFor("changed-etag", first).key).not.toBe(first.key);
});
test("legacy and extended manual revisions preserve canonical pins and proposal rejection union", () => {
  const legacy = cases.find((f: { id: string }) => f.id === "getManualRevision:success")?.response
    .data;
  if (!legacy) throw Error("MISSING_FIXTURE");
  const fields = revisionFields(legacy);
  expect(fields.origin.status).toBe("resolved");
  expect(fields.evidenceIds.length).toBeGreaterThan(0);
  const rejected = cases.find(
    (f: { id: string }) => f.id === "decideTripProposal:reject-before-first-decision",
  ).response.data;
  expect(proposalResult(rejected)).toBe("proposal");
  expect(Object.keys(tripTranslations.en).sort()).toEqual(Object.keys(tripTranslations.ru).sort());
});

test("driver corrections need a fact and closed fields; proposals keep their changes constraint", () => {
  const reason = "Synthetic supported correction",
    id = crypto.randomUUID();
  const input = schema("TripCorrectionInput");
  // A reason and evidence without a correctable fact is not a correction (VTC-169).
  expect(input.safeParse({ reason, evidenceIds: [] }).success).toBe(false);
  expect(input.safeParse({ reason, evidenceIds: [], actualDistanceM: "312000" }).success).toBe(
    true,
  );
  expect(input.safeParse({ reason, evidenceIds: [id], cargoId: id }).success).toBe(true);
  // The staff-only link and assignment fields are gone from the author command.
  expect(
    input.safeParse({ reason, evidenceIds: [], cargoId: id, correctionRequestId: id }).success,
  ).toBe(false);
  expect(
    input.safeParse({ reason, evidenceIds: [], cargoId: id, qualificationAssignmentId: id })
      .success,
  ).toBe(false);
  const proposal = cases.find((f: { id: string }) => f.id === "getTripProposal:success").response
    .data;
  expect(
    schema("TripProposal").safeParse({ ...proposal, kind: "resolution", changes: null }).success,
  ).toBe(false);
  expect(
    schema("TripProposal").safeParse({
      ...proposal,
      kind: "resolution",
      changes: { actualDistanceM: "0" },
    }).success,
  ).toBe(true);
});

test("the web reader matches authoritative generated AJV semantics for corrections and proposals", async () => {
  const { createSchemaValidator } = await import("../../apps/api/src/platform/http/schemas.ts"),
    ajv = createSchemaValidator(),
    id = crypto.randomUUID(),
    base = { reason: "Fictional supported correction", evidenceIds: [] };
  const inputs = [
    base,
    { ...base, actualDistanceM: "0" },
    { ...base, actualDistanceM: "312000", actualStartAt: "2026-11-22T10:00:00.000Z" },
    { ...base, actualStartAt: "2026-11-22T10:00:00Z" },
    { ...base, actualDistanceM: 0 },
    { ...base, cargoId: id, correctionRequestId: id },
    { ...base, actualDistanceM: "1", extra: "forbidden" },
    { reason: "", evidenceIds: [], actualDistanceM: "1" },
    { ...base, evidenceIds: [id, id], actualDistanceM: "1" },
  ];
  const validate = ajv.compile({ $ref: "urn:vtc:browser:v1#/$defs/TripCorrectionInput" });
  for (const value of inputs)
    expect(schema("TripCorrectionInput").safeParse(value).success).toBe(!!validate(value));
  const proposal = cases.find((f: { id: string }) => f.id === "getTripProposal:success").response
      .data,
    check = ajv.compile({ $ref: "urn:vtc:browser:v1#/$defs/TripProposal" });
  for (const kind of ["resolution", "correction_request", "invalid"])
    for (const changes of [null, {}, { actualDistanceM: "0" }, { actualDistanceM: 0 }]) {
      const value = { ...proposal, kind, changes };
      expect(schema("TripProposal").safeParse(value).success).toBe(!!check(value));
    }
});

test("manual revision readback keeps paired reference dates and closed fields in Ajv and Zod", async () => {
  const { createSchemaValidator } = await import("../../apps/api/src/platform/http/schemas.ts");
  const ajv = createSchemaValidator().compile({
    $ref: "urn:vtc:browser:v1#/$defs/EnvelopeManualRevision",
  });
  const zod = schema("EnvelopeManualRevision");
  const undated = cases.find(
    (f: { id: string }) => f.id === "getManualReportRevision:success",
  ).response;
  const dated = cases.find(
    (f: { id: string }) => f.id === "getManualReportRevision:dated",
  ).response;
  const { startedAt, completedAt, ...withoutDates } = dated.data.fields;
  for (const [fields, expected] of [
    [undated.data.fields, true],
    [dated.data.fields, true],
    [withoutDates, true],
    [{ ...withoutDates, startedAt }, false],
    [{ ...withoutDates, completedAt }, false],
    [{ ...dated.data.fields, startedAt: "2026-10-20" }, false],
    [{ ...withoutDates, extra: true }, false],
    [{ ...dated.data.fields, extra: true }, false],
  ] as const) {
    const value = { ...dated, data: { ...dated.data, fields } };
    expect(ajv(value), "server validation").toBe(expected);
    const result = zod.safeParse(value);
    expect(result.success, "browser validation").toBe(expected);
    if (result.success) expect(result.data).toEqual(value);
  }
});

test("the trips decision filter names a returned trip as needing fixes, badges keep their key", () => {
  // VTC-114 has one returned status that the driver fixes and resubmits, no final rejection.
  expect(tripTranslations.ru.decisionFilter_rejected).toBe("Нужно исправить");
  expect(tripTranslations.en.decisionFilter_rejected).toBe("Needs fixes");
  // Decision badges and review filters still use the shared key until VTC-136 renames them.
  expect(tripTranslations.ru.rejected).toBe("Отклонено");
  expect(tripTranslations.en.rejected).toBe("Rejected");
});
