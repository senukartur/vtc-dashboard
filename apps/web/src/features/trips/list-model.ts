import type { operations } from "@vtc/contracts";
import {
  baseFromDisplay,
  type DistanceUnit,
  decimalShift,
  displayThousandths,
  distanceUnit,
  formatGameMoney,
  formatQuantity,
  type Game,
  gameCurrency,
  type Locale,
} from "../../shared/formatting.js";
import { bothGames, gameDistanceText, playedGames } from "../../shared/game-distance.js";
import { computePeriodDates, periods } from "../dashboard/model.js";
import { type DTO, tripFilters, validId } from "./transport.js";

/** Display-only rounding to whole kilometres or miles; exact stored metres remain unchanged. */
export function roundedTripDistanceM(
  value: string | null,
  unit: DistanceUnit = "km",
): string | null {
  if (value === null) return null;
  const [whole = "0", fraction = ""] = decimalShift(displayThousandths(value, unit), 3).split(".");
  const rounded = BigInt(whole) + (fraction[0] && fraction[0] >= "5" ? 1n : 0n);
  return baseFromDisplay(rounded.toString(), unit);
}

/**
 * Lifetime accepted distance: kilometres with each game in its own unit, "12 345 km (ETS2 12 000
 * km · ATS 214 mi)", while both games count; a total of one game's trips alone reads in that game's unit.
 */
export function lifetimeDistance(totals: DTO["LifetimeTripTotals"], locale: Locale): string {
  const split = bothGames(totals.byGame);
  const played = playedGames(totals.byGame);
  const only = played.length === 1 ? played[0] : undefined;
  if (only) return formatQuantity(only.actualDistanceM, distanceUnit(only.game), locale);
  const total = formatQuantity(totals.actualDistanceM, "km", locale);
  return split
    ? `${total} (${split.map((item) => gameDistanceText(item, locale)).join(" · ")})`
    : total;
}

/** Trip revenue in the currency the telemetry reported, else the game's own: euros or dollars. */
export function formatTripRevenue(revenue: DTO["TripRevenue"], game: Game, locale: Locale): string {
  return formatGameMoney(revenue.amount, revenue.currency ?? gameCurrency(game), locale);
}

type ListQuery = NonNullable<operations["listTrips"]["parameters"]["query"]>;
export type TripOrder = Extract<ListQuery["order"], `completion_${string}`>;
export const SEARCH_LIMIT = 128;

export function tripSearch(value: string) {
  // Count Unicode code points, the length unit of the JSON Schema string constraint.
  return Array.from(value.trim()).slice(0, SEARCH_LIMIT).join("").trimEnd();
}

export function tripListFilters(params: URLSearchParams) {
  const filters = tripFilters(params);
  const owner = params.get("ownerId") ?? undefined;
  const period = periods.find((value) => value === params.get("period"));
  const order: TripOrder =
    params.get("order") === "completion_asc" ? "completion_asc" : "completion_desc";
  return {
    ...filters,
    decision: filters.scope === "mine" ? filters.decision : undefined,
    ownerId: filters.scope === "company" && validId(owner) ? owner.toLowerCase() : undefined,
    q: tripSearch(params.get("q") ?? ""),
    period,
    order,
  };
}

/** Convert one local date boundary to an instant. Choose the earlier instant in a fold and
 * advance by the offset change if midnight falls in a gap. */
function localMidnight(date: string, formatter: Intl.DateTimeFormat) {
  const midnight = Date.parse(`${date}T00:00:00Z`);
  const offsetAt = (instant: number) => {
    const parts = formatter.formatToParts(instant);
    const value = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((part) => part.type === type)?.value;
    const local = `${value("year")}-${value("month")}-${value("day")}T${value("hour")}:${value("minute")}:${value("second")}Z`;
    return Date.parse(local) - instant;
  };
  const day = 86_400_000;
  const earlier = midnight - offsetAt(midnight + day);
  const later = midnight - offsetAt(midnight - day);
  const first = Math.min(earlier, later);
  return new Date(first + offsetAt(first) === midnight ? first : Math.max(earlier, later));
}

export function tripPeriodBounds(
  period: NonNullable<ReturnType<typeof tripListFilters>["period"]>,
  now: Date,
  timeZone: string,
): { from: string; toExclusive: string } | undefined {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    return undefined;
  }
  const { fromDate, toDateExclusive } = computePeriodDates(period, now, timeZone);
  return {
    from: localMidnight(fromDate, formatter).toISOString(),
    toExclusive: localMidnight(toDateExclusive, formatter).toISOString(),
  };
}

const timestampLabels = {
  actual_completion: null,
  manual_confirmation: "manual_confirmation",
  unknown: "reportingColumn",
} as const satisfies Record<NonNullable<DTO["TripSummary"]["reportingBasis"]>, string | null>;

export function tripListTimestamp(trip: DTO["TripSummary"]) {
  if (!trip.reportingAt) return null;
  return { at: trip.reportingAt, label: timestampLabels[trip.reportingBasis ?? "unknown"] };
}
