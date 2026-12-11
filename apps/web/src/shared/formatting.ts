export type Locale = "ru" | "en";
const localeTag = { ru: "ru-RU", en: "en-GB" } as const;
const missing = { ru: "Недоступно", en: "Unavailable" } as const;

/** Lossless base-10 division by powers of ten. No canonical quantity passes through Number. */
export function decimalShift(value: string, places: number): string {
  if (
    !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) ||
    !Number.isInteger(places) ||
    places < 0 ||
    places > 9
  )
    throw new Error("INVALID_DECIMAL");
  const [integer = "0", fraction = ""] = value.split(".");
  const digits = integer.padStart(places + 1, "0");
  const whole = places ? digits.slice(0, -places) : digits;
  const decimals = `${places ? digits.slice(-places) : ""}${fraction}`.replace(/0+$/, "");
  return `${whole}${decimals ? `.${decimals}` : ""}`;
}

export function formatDecimal(value: string | null, locale: Locale): string {
  if (value === null) return missing[locale];
  const canonical = decimalShift(value, 0);
  const [integer = "0", fraction] = canonical.split(".");
  const formatter = new Intl.NumberFormat(localeTag[locale]);
  const separator =
    new Intl.NumberFormat(localeTag[locale], { minimumFractionDigits: 1 })
      .formatToParts(1)
      .find((part) => part.type === "decimal")?.value ?? ".";
  return `${formatter.format(BigInt(integer))}${fraction ? `${separator}${fraction}` : ""}`;
}

export type Game = "ets2" | "ats";
/** Display unit of a distance: kilometres in ETS2, miles in ATS. Base values stay metres. */
export type DistanceUnit = "km" | "mi";
export type QuantityUnit = DistanceUnit | "t";

/** The distance unit the game itself shows; kilometres when the game is unknown or mixed. */
export function distanceUnit(game: Game | null | undefined): DistanceUnit {
  return game === "ats" ? "mi" : "km";
}

/** The currency the game pays in: euros in ETS2, US dollars in ATS. */
export function gameCurrency(game: Game): "EUR" | "USD" {
  return game === "ats" ? "USD" : "EUR";
}

const unitNames = {
  km: { ru: "км", en: "km" },
  mi: { ru: "миль", en: "mi" },
  t: { ru: "т", en: "t" },
} as const;

export function unitLabel(unit: QuantityUnit, locale: Locale): string {
  return unitNames[unit][locale];
}

/** Millimetres in one international mile (1 mi = 1609.344 m exactly). */
const MILE_MM = 1_609_344n;

function decimalParts(value: string) {
  decimalShift(value, 0);
  const [integer = "0", fraction = ""] = value.split(".");
  return { digits: BigInt(`${integer}${fraction}`), scale: 10n ** BigInt(fraction.length) };
}

/**
 * A base-unit value (metres or kilograms) in thousandths of the display unit, as a canonical
 * decimal: exact for kilometres and tonnes, thousandths of a mile rounded half up for miles.
 */
export function displayThousandths(value: string, unit: QuantityUnit): string {
  if (unit !== "mi") return decimalShift(value, 0);
  const { digits, scale } = decimalParts(value);
  // metres × 1000 / 1609.344 = metres × 10^6 / 1 609 344 thousandths of a mile.
  const denominator = MILE_MM * scale;
  return ((digits * 1_000_000n * 2n + denominator) / (denominator * 2n)).toString();
}

/** An entered amount in display units (canonical decimal) as an exact base-unit string. */
export function baseFromDisplay(value: string, unit: QuantityUnit): string {
  if (unit !== "mi") {
    const [integer = "0", fraction = ""] = value.split(".");
    const whole = `${integer}${fraction.slice(0, 3).padEnd(3, "0")}`.replace(/^0+(?=\d)/, "");
    const rest = fraction.slice(3).replace(/0+$/, "");
    return rest ? `${whole}.${rest}` : whole;
  }
  // Miles × 1609.344 terminates, so the metres stay exact.
  const { digits, scale } = decimalParts(value);
  const places = scale.toString().length - 1 + 3;
  const text = (digits * MILE_MM).toString().padStart(places + 1, "0");
  const whole = text.slice(0, -places).replace(/^0+(?=\d)/, "");
  const fraction = text.slice(-places).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

export function formatQuantity(value: string | null, unit: QuantityUnit, locale: Locale): string {
  if (value === null) return missing[locale];
  return `${formatDecimal(decimalShift(displayThousandths(value, unit), 3), locale)} ${unitLabel(unit, locale)}`;
}

/** A whole-number game amount (revenue) in the game's currency: "12 345 €", "$12,345". */
export function formatGameMoney(amount: string, currency: string, locale: Locale): string {
  if (!/^-?(0|[1-9]\d*)$/.test(amount)) return missing[locale];
  try {
    return new Intl.NumberFormat(localeTag[locale], {
      style: "currency",
      currency,
      currencyDisplay: "narrowSymbol",
      maximumFractionDigits: 0,
    })
      .format(BigInt(amount))
      .replace("-", "−");
  } catch {
    // A reported code that is not an ISO currency keeps its own text.
    const negative = amount.startsWith("-");
    return `${negative ? "−" : ""}${formatDecimal(negative ? amount.slice(1) : amount, locale)} ${currency}`;
  }
}

export function formatUtc(value: string | null, locale: Locale, timeZone: string): string {
  if (value === null || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value))
    return missing[locale];
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== value.slice(0, 19))
    return missing[locale];
  try {
    return new Intl.DateTimeFormat(localeTag[locale], {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone,
    }).format(date);
  } catch {
    return missing[locale];
  }
}

/** Approximation is permitted only for chart geometry; use exact strings for all visible values. */
export function chartGeometry(value: string): number | null {
  decimalShift(value, 0);
  const converted = Number(value);
  return Number.isFinite(converted) && converted <= Number.MAX_SAFE_INTEGER ? converted : null;
}

/**
 * The saved display time zone with only null ("as on the device") resolved to the browser's zone.
 * A saved zone is returned as is, even when invalid, so callers can detect and report it.
 */
export function savedTimeZone(saved: string | null): string {
  return saved ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
}

/**
 * Display time zone for formatting a saved account preference. Null means "as on the device": the
 * browser's resolved zone. A missing or invalid zone falls back to UTC.
 */
export function accountTimeZone(saved: string | null | undefined): string {
  const zone = saved === undefined ? undefined : savedTimeZone(saved);
  if (!zone) return "UTC";
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return zone;
  } catch {
    return "UTC";
  }
}
