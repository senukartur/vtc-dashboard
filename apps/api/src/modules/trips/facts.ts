import type { components } from "@vtc/contracts";
import { createSchemaValidator } from "../../platform/http/schemas.js";
import { createTripGroups } from "./groups.js";
import { applicationId, type TxContext, type UnitOfWork } from "@vtc/db";
import {
  and,
  asc,
  eq,
  isNull,
  sql,
  tripResolutions,
  inArray,
  sourceMessages,
  sourcePayloads,
  sourceTrips,
  tripFacts,
  tripFactTrailers,
} from "@vtc/db/trips-schema";
import { decimal } from "../sources/contracts/canonical.js";
import { compareDecimal, isValidNonNegativeDecimal } from "../sources/contracts/decimal.js";
import type {
  Fact,
  NormalizedTripEvidence,
  RecordedTelemetry,
  TripEntity,
} from "../sources/contracts/evidence.js";
import { telemetryJobType } from "../sources/contracts/telemetry.js";

// Precise damage beyond the relational DECIMAL scale stays in retained normalized evidence.
function preciseDamage(
  fact: Fact<string> | undefined,
): fact is Extract<Fact<string>, { status: "known" }> {
  return (
    fact?.status === "known" &&
    fact.sourceField === "snapshot.cargoDamage" &&
    isValidNonNegativeDecimal(fact.value) &&
    fact.value.length > 20 &&
    fact.value.length <= 326 &&
    compareDecimal(fact.value, "1") <= 0
  );
}

function legacyGameMode(provenance: unknown): RecordedTelemetry["gameMode"] {
  const mode = (provenance as { mode?: { mode?: unknown } } | null)?.mode?.mode;
  switch (mode) {
    case "single-player":
    case "truckersmp":
    case "haulmp":
      return mode;
    default:
      return "unknown";
  }
}

export function effectiveGameMode(
  evidence: NormalizedTripEvidence | undefined,
): RecordedTelemetry["gameMode"] {
  return evidence?.provider === "ets2telemetry"
    ? (evidence.recordedTelemetry?.gameMode ?? legacyGameMode(evidence.provenance))
    : "unknown";
}

type CargoClassification = components["schemas"]["TripCargoClassification"];
const adrClasses = new Set([1, 2, 3, 4, 6, 8]);
const cargoGroups = new Set<string>([
  "bulk",
  "construction",
  "containers",
  "fragile",
  "gooseneck",
  "inloader",
  "liquid",
  "livestock",
  "machinery",
  "oversize",
  "refrigerated",
]);

/**
 * Display labels the telemetry client reported in event v1.3, without its raw fragility value.
 * The ADR group is carried by `adr`. A missing, null or malformed report reads as none, and so
 * does a report on a fact whose cargo a staff resolution replaced: it described the old cargo.
 */
export function reportedCargoClassification(
  evidence: Pick<NormalizedTripEvidence, "provider" | "provenance" | "cargo">,
): CargoClassification | undefined {
  if (evidence.provider !== "ets2telemetry") return undefined;
  if (evidence.cargo.status === "known" && evidence.cargo.sourceField.startsWith("resolution/"))
    return undefined;
  const c = (evidence.provenance as { cargoClassification?: unknown } | null)
    ?.cargoClassification as Record<string, unknown> | null | undefined;
  if (!c || typeof c !== "object") return undefined;
  const { fragile, valuable, overweight, oversize, groups } = c;
  const adr = c.adr as { state?: unknown; class?: unknown } | null | undefined;
  if (
    typeof fragile !== "boolean" ||
    typeof valuable !== "boolean" ||
    typeof overweight !== "boolean" ||
    (oversize !== null && typeof oversize !== "boolean") ||
    !Array.isArray(groups)
  )
    return undefined;
  let reportedAdr: CargoClassification["adr"];
  if (adr?.state === "none" || adr?.state === "unsupported") reportedAdr = { state: adr.state };
  else if (adr?.state === "class" && adrClasses.has(adr.class as number))
    reportedAdr = { state: "class", class: adr.class as 1 | 2 | 3 | 4 | 6 | 8 };
  else return undefined;
  return {
    fragile,
    valuable,
    adr: reportedAdr,
    overweight,
    oversize,
    groups: [...new Set(groups)].filter((group): group is CargoClassification["groups"][number] =>
      cargoGroups.has(group),
    ),
  };
}

/** Exact observed revenue only; no expected-income fallback or inferred game currency. */
export function observedRevenue(
  evidence: Pick<NormalizedTripEvidence, "provider" | "money"> | undefined,
): components["schemas"]["TripRevenue"] | null {
  if (evidence?.provider !== "ets2telemetry") return null;
  const money = evidence.money as {
    revenue?: {
      available?: unknown;
      value?: { raw?: unknown; sdkType?: unknown; currency?: { status?: unknown; code?: unknown } };
    };
  } | null;
  const revenue = money?.revenue;
  const value = revenue?.value;
  const amount = value?.raw;
  if (
    revenue?.available !== true ||
    value?.sdkType !== "s64" ||
    typeof amount !== "string" ||
    !/^(0|[1-9][0-9]{0,18}|-[1-9][0-9]{0,18})$/.test(amount)
  )
    return null;
  const exact = BigInt(amount);
  if (exact < -9223372036854775808n || exact > 9223372036854775807n) return null;
  const currency = value.currency;
  const code = currency?.code;
  return {
    amount,
    currency:
      currency?.status === "sdk-documented" &&
      typeof code === "string" &&
      code.trim().length > 0 &&
      code.length <= 16 &&
      Array.from(code).every(
        (character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
      )
        ? code
        : null,
  };
}

export function createFactRepository(unit: UnitOfWork) {
  const c = (tx: TxContext) => unit.client(tx),
    groups = createTripGroups(unit),
    validChanges = createSchemaValidator().compile({
      $ref: "urn:vtc:browser:v1#/$defs/ResolutionChanges",
    });
  async function legacyJobType(tx: TxContext, sourceRecordId: string) {
    const [row] = await c(tx)
      .select({ content: sourcePayloads.content })
      .from(sourcePayloads)
      .where(
        and(
          eq(sourcePayloads.messageId, sourceRecordId),
          isNull(sourcePayloads.expiredAt),
          sql`OCTET_LENGTH(${sourcePayloads.content}) <= 65536`,
        ),
      )
      .for("share");
    if (row?.content) {
      try {
        const event = JSON.parse(row.content) as {
          snapshot?: { job?: { market?: unknown } };
        } | null;
        return telemetryJobType(event?.snapshot?.job?.market);
      } catch {
        // Unreadable retained content cannot establish a market classification.
      }
    }
    return "unknown";
  }

  return {
    async projectEffective(tx: TxContext, evidence: NormalizedTripEvidence) {
      if (evidence.provider !== "ets2telemetry") return effectiveFacts(evidence);
      const recorded = evidence.recordedTelemetry ?? {
        jobType: await legacyJobType(tx, evidence.sourceRecordId),
        gameMode: effectiveGameMode(evidence),
        hardModeResult: "unknown",
      };
      return effectiveFacts(evidence, {
        jobType: recorded.jobType,
        gameMode: recorded.gameMode,
        hardModeResult: recorded.hardModeResult,
      });
    },
    async insert(
      tx: TxContext,
      tripId: string,
      f: NormalizedTripEvidence,
      adapterVersion: number,
      derived?: { baseFactId: string; resolutionRevisionId: string },
    ) {
      const entity = (value: Fact<TripEntity>) =>
        value.status === "known" ? value.value.entityId : null;
      const quantity = (value: Fact<string>) => (value.status === "known" ? value.value : null);
      const code = (value: string | null | undefined) =>
        value == null ? null : Buffer.from(value, "utf8");
      await c(tx)
        .insert(tripFacts)
        .values({
          id: f.factRevisionId,
          kind: derived ? "derived" : "source",
          messageId: derived ? null : f.sourceRecordId,
          baseFactId: derived?.baseFactId ?? null,
          resolutionRevisionId: derived?.resolutionRevisionId ?? null,
          derivedSourceMessageId: derived ? f.sourceRecordId : null,
          canonicalTripId: tripId,
          adapterVersion,
          outcome: f.outcome,
          recording: f.recording,
          startUtc: f.start.utc,
          startBasis: f.start.basis,
          startVerified: f.start.verifiedActual,
          endUtc: f.end.utc,
          endBasis: f.end.basis,
          endVerified: f.end.verifiedActual,
          originCityId: entity(f.origin),
          destinationCityId: entity(f.destination),
          originDepotId: f.companies?.origin.depotId ?? null,
          destinationDepotId: f.companies?.destination.depotId ?? null,
          originCompanyCode: code(f.companies?.origin.code),
          destinationCompanyCode: code(f.companies?.destination.code),
          cargoId: entity(f.cargo),
          adrClass: f.adrCategory.status === "known" ? f.adrCategory.value : null,
          cargoMassKg: quantity(f.cargoMassKg),
          actualDistanceM: quantity(f.actualDistanceM),
          measuredSegmentM: quantity(f.measuredSegmentM),
          plannedDistanceM: quantity(f.plannedDistanceM),
          deliveredDistanceM: quantity(f.deliveredDistanceM),
          fuelUsedL: quantity(f.fuelUsedL),
          cargoDamageFraction: preciseDamage(f.cargoDamageFraction)
            ? null
            : quantity(f.cargoDamageFraction),
          wholeTripDistanceSupported: f.wholeTripDistanceSupported,
          trailersComplete: f.trailers.complete,
          trailerCount: f.trailers.items.length,
          ruleContextComplete: f.ruleContextComplete,
          reasons: [...f.reasonCodes],
          evidence: f,
        });
      if (f.trailers.items.length > 10) throw new Error("SOURCE_TRAILER_BOUND_EXCEEDED");
      if (f.trailers.items.length)
        await c(tx)
          .insert(tripFactTrailers)
          .values(
            f.trailers.items.map((item, position) => ({
              tripFactId: f.factRevisionId,
              position,
              trailerId:
                item.status === "known" && item.value.identityKind === "type" ? null : entity(item),
              trailerTypeId:
                item.status === "known" && item.value.identityKind === "type"
                  ? item.value.entityId
                  : null,
              sourceField: item.status === "known" ? item.sourceField : null,
              unknownReason: item.status === "unknown" ? item.reasonCode : null,
            })),
          );
    },
    async read(tx: TxContext, ids: string[], current = false) {
      const result = new Map<string, { tripId: string; evidence: NormalizedTripEvidence }>();
      const unique = [...new Set(ids)].map(applicationId);
      if (unique.length > 100) throw new Error("SOURCE_FACT_BATCH_BOUND_EXCEEDED");
      if (!unique.length) return result;
      const rowsQuery = c(tx)
        .select({
          stored: tripFacts,
          provider: sourceMessages.provider,
          ownerUserId: sourceTrips.ownerId,
          game: sourceTrips.game,
        })
        .from(tripFacts)
        .innerJoin(
          sourceMessages,
          eq(
            sourceMessages.id,
            sql`COALESCE(${tripFacts.messageId},${tripFacts.derivedSourceMessageId})`,
          ),
        )
        .innerJoin(sourceTrips, eq(sourceTrips.id, sourceMessages.sourceTripId))
        .where(inArray(tripFacts.id, unique));
      // A command may have locked a pointer committed after its RR snapshot began.
      // Read the complete immutable projection from that same current view.
      const rows = await (current ? rowsQuery.for("share") : rowsQuery);
      const derived = rows.filter((r) => r.stored.kind === "derived"),
        baseIds = [
          ...new Set(derived.flatMap((r) => (r.stored.baseFactId ? [r.stored.baseFactId] : []))),
        ],
        resolutionIds = derived.flatMap((r) =>
          r.stored.resolutionRevisionId ? [r.stored.resolutionRevisionId] : [],
        );
      const bases = baseIds.length
        ? await c(tx).select().from(tripFacts).where(inArray(tripFacts.id, baseIds)).for("share")
        : [];
      const resolutions = resolutionIds.length
        ? await c(tx)
            .select()
            .from(tripResolutions)
            .where(inArray(tripResolutions.id, resolutionIds))
            .for("share")
        : [];
      const trailersQuery = c(tx)
        .select()
        .from(tripFactTrailers)
        .where(inArray(tripFactTrailers.tripFactId, [...new Set([...unique, ...baseIds])]))
        .orderBy(asc(tripFactTrailers.position));
      const trailers = await (current ? trailersQuery.for("share") : trailersQuery);
      for (const row of rows) {
        const stored = row.stored,
          metadata = stored.evidence as NormalizedTripEvidence,
          messageId = stored.messageId ?? stored.derivedSourceMessageId;
        if (!messageId) throw new Error("SOURCE_PROVENANCE_MISSING");
        if (stored.kind === "derived") {
          const resolution = resolutions.find((r) => r.id === stored.resolutionRevisionId),
            base = bases.find((b) => b.id === stored.baseFactId);
          if (
            !resolution ||
            !base ||
            base.id === stored.id ||
            base.baseFactId === stored.id ||
            resolution.baseFactId !== base.id ||
            resolution.tripId !== stored.canonicalTripId ||
            (base.messageId ?? base.derivedSourceMessageId) !== messageId ||
            !validChanges(resolution.changes) ||
            !resolution.reason.trim()
          )
            throw new Error("DERIVED_PROVENANCE_INVALID");
          const own = await groups.resolve(tx, stored.canonicalTripId, "share"),
            previous = await groups.resolve(tx, base.canonicalTripId, "share");
          if (own.id !== previous.id || own.ownerId !== row.ownerUserId || own.game !== row.game)
            throw new Error("DERIVED_PROVENANCE_SCOPE_INVALID");
          const baseDamage = (base.evidence as NormalizedTripEvidence).cargoDamageFraction;
          if (
            (preciseDamage(baseDamage) || preciseDamage(metadata?.cargoDamageFraction)) &&
            (!preciseDamage(baseDamage) ||
              !preciseDamage(metadata?.cargoDamageFraction) ||
              baseDamage.value !== metadata.cargoDamageFraction.value)
          )
            throw new Error("DERIVED_PROVENANCE_VALUE_MISMATCH");
          const changes = resolution.changes as Record<string, string>;
          for (const [key, column] of [
            ["actualDistanceM", "actualDistanceM"],
            ["cargoMassKg", "cargoMassKg"],
            ["actualStartAt", "startUtc"],
            ["actualCompletedAt", "endUtc"],
            ["originCityId", "originCityId"],
            ["destinationCityId", "destinationCityId"],
            ["cargoId", "cargoId"],
          ] as const) {
            const actual = stored[column],
              expected = changes[key] ?? base[column];
            const quantity = column === "actualDistanceM" || column === "cargoMassKg";
            if (
              (actual === null ? null : quantity ? decimal(actual) : actual) !==
              (expected === null ? null : quantity ? decimal(expected as string) : expected)
            )
              throw new Error("DERIVED_PROVENANCE_VALUE_MISMATCH");
          }
          for (const key of [
            "outcome",
            "recording",
            "measuredSegmentM",
            "plannedDistanceM",
            "deliveredDistanceM",
            "fuelUsedL",
            "cargoDamageFraction",
          ] as const)
            if (stored[key] !== base[key]) throw new Error("DERIVED_PROVENANCE_VALUE_MISMATCH");
          if (row.provider === "manual" && (changes.actualStartAt || changes.actualCompletedAt))
            throw new Error("DERIVED_MANUAL_TIME_FORBIDDEN");
          for (const [field, key] of [
            ["start", "actualStartAt"],
            ["end", "actualCompletedAt"],
          ] as const) {
            if (
              changes[key] &&
              (stored[`${field}Basis`] !== "staff-resolution" || !stored[`${field}Verified`])
            )
              throw new Error("DERIVED_TIME_PROVENANCE_INVALID");
            if (
              !changes[key] &&
              (stored[`${field}Basis`] !== base[`${field}Basis`] ||
                stored[`${field}Verified`] !== base[`${field}Verified`])
            )
              throw new Error("DERIVED_TIME_PROVENANCE_INVALID");
          }
          const actualTrailers = trailers.filter((t) => t.tripFactId === stored.id),
            baseTrailers = trailers.filter((t) => t.tripFactId === base.id);
          if (
            changes.trailerTypeId
              ? actualTrailers.length !== 1 ||
                !stored.trailersComplete ||
                (actualTrailers[0]?.trailerId ?? actualTrailers[0]?.trailerTypeId) !==
                  changes.trailerTypeId
              : stored.trailersComplete !== base.trailersComplete ||
                JSON.stringify(actualTrailers.map((t) => [t.trailerId, t.trailerTypeId])) !==
                  JSON.stringify(baseTrailers.map((t) => [t.trailerId, t.trailerTypeId]))
          )
            throw new Error("DERIVED_TRAILER_PROVENANCE_INVALID");
        }
        if (![1, 2].includes(stored.adapterVersion))
          throw new Error("UNSUPPORTED_SOURCE_FACT_VERSION");
        if (!metadata || typeof metadata !== "object") throw new Error("SOURCE_PROVENANCE_MISSING");
        const unknown = <T>(meta: Fact<T>): Fact<T> => ({
          status: "unknown",
          reasonCode: meta?.status === "unknown" ? meta.reasonCode : "normalized_unknown",
          sourceRecordId: messageId,
        });
        const known = <T>(value: T, meta: Fact<T>): Fact<T> => {
          if (meta?.status !== "known" || typeof meta.sourceField !== "string")
            throw new Error("SOURCE_PROVENANCE_MISSING");
          return {
            status: "known",
            value,
            sourceRecordId: messageId,
            sourceField: meta.sourceField,
          };
        };
        const entity = (id: string | null, meta: Fact<TripEntity>): Fact<TripEntity> =>
          id === null ? unknown(meta) : known({ entityId: id }, meta);
        const quantity = (value: string | null, meta: Fact<string>): Fact<string> =>
          value === null ? unknown(meta) : known(decimal(value), meta);
        const orderedTrailers = trailers.filter((t) => t.tripFactId === stored.id);
        if (
          orderedTrailers.length !== stored.trailerCount ||
          orderedTrailers.some((t, index) => t.position !== index)
        )
          throw new Error("SOURCE_TRAILER_HISTORY_INCOMPLETE");
        const items: Fact<TripEntity>[] = orderedTrailers.map((t) => {
          const entityId = t.trailerId ?? t.trailerTypeId;
          if (entityId === null)
            return {
              status: "unknown",
              reasonCode: t.unknownReason ?? "normalized_unknown",
              sourceRecordId: messageId,
            };
          if (!t.sourceField) throw new Error("SOURCE_TRAILER_REF_INCONSISTENT");
          return {
            status: "known",
            value: {
              entityId,
              ...(t.trailerTypeId ? { identityKind: "type" as const } : {}),
            },
            sourceRecordId: messageId,
            sourceField: t.sourceField,
          };
        });
        const evidence: NormalizedTripEvidence = {
          sourceRecordId: messageId,
          factRevisionId: stored.id,
          provider: row.provider,
          ownerUserId: row.ownerUserId,
          game: row.game,
          outcome: stored.outcome,
          recording: stored.recording,
          start: {
            utc: stored.startUtc,
            basis: stored.startBasis,
            verifiedActual: stored.startVerified,
          },
          end: { utc: stored.endUtc, basis: stored.endBasis, verifiedActual: stored.endVerified },
          origin: entity(stored.originCityId, metadata.origin),
          destination: entity(stored.destinationCityId, metadata.destination),
          cargo: entity(stored.cargoId, metadata.cargo),
          adrCategory:
            stored.adrClass === null
              ? unknown(metadata.adrCategory)
              : known(stored.adrClass, metadata.adrCategory),
          cargoMassKg: quantity(stored.cargoMassKg, metadata.cargoMassKg),
          actualDistanceM: quantity(stored.actualDistanceM, metadata.actualDistanceM),
          measuredSegmentM: quantity(stored.measuredSegmentM, metadata.measuredSegmentM),
          plannedDistanceM: quantity(stored.plannedDistanceM, metadata.plannedDistanceM),
          deliveredDistanceM: quantity(stored.deliveredDistanceM, metadata.deliveredDistanceM),
          fuelUsedL: quantity(stored.fuelUsedL, metadata.fuelUsedL),
          cargoDamageFraction:
            row.provider === "ets2telemetry" &&
            stored.cargoDamageFraction === null &&
            preciseDamage(metadata.cargoDamageFraction)
              ? known(metadata.cargoDamageFraction.value, metadata.cargoDamageFraction)
              : quantity(stored.cargoDamageFraction, metadata.cargoDamageFraction),
          trailers: { complete: stored.trailersComplete, items },
          wholeTripDistanceSupported: stored.wholeTripDistanceSupported,
          ruleContextComplete: stored.ruleContextComplete,
          reasonCodes: stored.reasons,
          // Facts stored before VTC-141 have no company columns and read back as unknown.
          companies: {
            origin: {
              depotId: stored.originDepotId,
              code: stored.originCompanyCode?.toString("utf8") ?? null,
            },
            destination: {
              depotId: stored.destinationDepotId,
              code: stored.destinationCompanyCode?.toString("utf8") ?? null,
            },
          },
          money: metadata.money,
          provenance: metadata.provenance,
          ...(metadata.recordedTelemetry && { recordedTelemetry: metadata.recordedTelemetry }),
        };
        result.set(stored.id, { tripId: stored.canonicalTripId, evidence });
      }
      return result;
    },
  };
}

/**
 * Whether the whole-trip distance of a fact comes from a reviewed resolution (an approved author
 * correction or a reviewer confirmation) rather than the source. Only derived facts carry it.
 */
export function resolvedDistance(evidence: NormalizedTripEvidence) {
  return (
    evidence.actualDistanceM.status === "known" &&
    evidence.actualDistanceM.sourceField.startsWith("resolution/")
  );
}

/** Cargo damage percentage of a telemetry fact; null when unknown or outside 0..1. */
export function damagePercent(evidence: NormalizedTripEvidence): number | null {
  const damage = evidence.cargoDamageFraction;
  if (evidence.provider !== "ets2telemetry" || damage.status !== "known") return null;
  const fraction = Number(damage.value);
  return fraction >= 0 && fraction <= 1 ? fraction * 100 : null;
}

/** Explicit normalized private projection; no raw payload, diagnostic text or money. */
function effectiveFacts(
  f: NormalizedTripEvidence,
  recordedTelemetry?: RecordedTelemetry,
): components["schemas"]["EffectiveTripFacts"] {
  const pin = (value: Fact<TripEntity>) =>
    value.status === "known" ? { entityId: value.value.entityId } : null;
  const quantity = (value: Fact<string>) => (value.status === "known" ? value.value : null);
  const cargoClassification = reportedCargoClassification(f);
  return {
    factRevisionId: f.factRevisionId,
    provider: f.provider,
    actualStartAt: f.start.verifiedActual ? f.start.utc : null,
    actualCompletedAt: f.end.verifiedActual ? f.end.utc : null,
    actualDistanceM: quantity(f.actualDistanceM),
    plannedDistanceM: quantity(f.plannedDistanceM),
    cargoMassKg: quantity(f.cargoMassKg),
    origin: pin(f.origin),
    destination: pin(f.destination),
    cargo: pin(f.cargo),
    trailers: f.trailers.items.map(pin),
    trailersComplete: f.trailers.complete,
    wholeTripDistanceSupported: f.wholeTripDistanceSupported,
    ruleContextComplete: f.ruleContextComplete,
    ...(recordedTelemetry && { recordedTelemetry }),
    ...(cargoClassification && { cargoClassification }),
  };
}
