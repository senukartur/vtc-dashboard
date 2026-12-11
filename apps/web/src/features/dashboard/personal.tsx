// My overview blocks (VTC-159): the own month with its place and comparison, the start steps for a
// member without trips and the phone link to the company overview. Lists only, no tables.
import type { TFunction } from "i18next";
import { ChevronRight } from "lucide-react";
import { useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import {
  type DistanceUnit,
  formatDecimal,
  formatQuantity,
  type Locale,
} from "../../shared/formatting.js";
import { bothGames } from "../../shared/game-distance.js";
import { isRateLimited, rateLimitSeconds } from "../../shared/rate-limit.js";
import { GameDistanceSplit, MixedDistanceTip } from "../../shared/ui/game-split.js";
import { Button, Card } from "../../shared/ui/primitives.js";
import { RateLimitNotice } from "../../shared/ui/rate-limit-notice.js";
import { KeepFocusButton } from "../events/components.js";
import { useBlockRetry } from "./blocks.js";
import { Skeleton } from "./components.js";
import { type CalendarRange, inclusiveRangeLabel } from "./model.js";
import type { DTO } from "./transport.js";
import type { DeltaLine, PlaceView, QueryView } from "./view-model.js";
import "./dashboard.css";

type MemberAnalytics = DTO["Analytics"];

/** "320 km more than 1–17 October", or why there is no comparison. */
function monthDeltaText(
  line: Exclude<DeltaLine, null | "pending">,
  range: CalendarRange,
  locale: Locale,
  t: TFunction<"dashboard">,
  unit: DistanceUnit,
) {
  const period = inclusiveRangeLabel(range, locale, "long");
  if (line.kind === "unavailable") return t("personal.unavailable");
  if (line.kind === "noBaseline") return t("personal.noBaseline", { range: period });
  if (line.kind === "same") return t("personal.same", { range: period });
  return t(line.kind === "up" ? "personal.more" : "personal.less", {
    distance: formatQuantity(line.difference, unit, locale),
    range: period,
  });
}

/**
 * "My November": the own accepted distance and trips of the reporting month, the place among
 * ranked members and the change against the same elapsed days of the previous month. A failed
 * read keeps the place and offers Retry; unavailable values are never shown as zero.
 */
export function MyMonthCard({
  query,
  delta,
  previousRange,
  place,
  month,
  locale,
  unit = "km",
  onRetry,
}: {
  query: QueryView<MemberAnalytics>;
  delta: DeltaLine;
  previousRange: CalendarRange | null;
  place: PlaceView;
  /** The month name in the interface language ("ноябрь", "November"). */
  month: string | undefined;
  locale: Locale;
  /** The filtered game's distance unit; both games use kilometres. */
  unit?: DistanceUnit;
  /** The page Retry: rereads a failed timezone first, then the month reads. */
  onRetry: () => void;
}) {
  const { t } = useTranslation("dashboard");
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const { retrying, error, retry } = useBlockRetry({ ...query, refetch: async () => onRetry() });
  const data = query.data;
  const failed = !data && (query.isError || retrying);
  const number = (value: number) => formatDecimal(String(value), locale);
  // The month over both games: kilometres, with each game in its own unit below.
  const split = data && unit === "km" ? bothGames(data.byGame) : null;

  const placeValue =
    place.kind === "ranked"
      ? place.ranked === undefined
        ? number(place.position)
        : t("metrics.placeOf", { position: number(place.position), ranked: number(place.ranked) })
      : place.kind === "notRanked"
        ? t("metrics.notRanked")
        : place.kind === "unavailable"
          ? formatDecimal(null, locale)
          : undefined;

  return (
    <Card className="dashboard-month" aria-labelledby={headingId} aria-busy={!data && !failed}>
      <div className="dashboard-card-head">
        <h2 id={headingId} ref={heading} tabIndex={-1}>
          {month ? (
            t("personal.month", { month })
          ) : (
            <Skeleton className="dashboard-skeleton-inline" />
          )}
        </h2>
      </div>
      {failed && (
        <div className="dashboard-block-error">
          {isRateLimited(error) ? (
            <RateLimitNotice seconds={rateLimitSeconds(error)} />
          ) : (
            <p>{t("personal.monthError")}</p>
          )}
          <KeepFocusButton
            variant="outline"
            focusTarget={() => heading.current?.focus()}
            onClick={retry}
          >
            {t("personal.retry")}
          </KeepFocusButton>
        </div>
      )}
      <dl className="dashboard-month-stats">
        {!failed && (
          <>
            <div>
              <dt>
                {t("personal.distance")}
                {split && (
                  <>
                    {" "}
                    <MixedDistanceTip locale={locale} />
                  </>
                )}
              </dt>
              <dd className="dashboard-month-value">
                {data ? formatQuantity(data.actualDistanceM, unit, locale) : <Skeleton />}
              </dd>
              {split && (
                <dd className="dashboard-month-sub">
                  <GameDistanceSplit byGame={split} locale={locale} />
                </dd>
              )}
            </div>
            <div>
              <dt>{t("personal.trips")}</dt>
              <dd className="dashboard-month-value">
                {data ? number(data.acceptedTrips) : <Skeleton />}
              </dd>
            </div>
          </>
        )}
        <div>
          <dt>{t("personal.place")}</dt>
          <dd className="dashboard-month-value">
            {placeValue ?? <Skeleton />}{" "}
            <Link to="/account/company" className="dashboard-month-place-link">
              {t("personal.inCompany")}
            </Link>
          </dd>
        </div>
      </dl>
      {!failed &&
        previousRange &&
        (data && delta !== null && delta !== "pending" ? (
          <p className={`dashboard-month-delta dashboard-delta-${delta.kind}`}>
            {monthDeltaText(delta, previousRange, locale, t, unit)}
          </p>
        ) : (
          <p className="dashboard-month-delta dashboard-kpi-delta-reserve" aria-hidden="true" />
        ))}
    </Card>
  );
}

/**
 * Shown instead of the statistics to a member who can submit trips and has none yet: connect
 * telemetry or send a manual report.
 */
export function StartStepsCard() {
  const { t } = useTranslation("dashboard");
  const headingId = useId();
  const steps = [
    {
      key: "telemetry",
      text: t("personal.stepTelemetry"),
      action: t("personal.stepTelemetryAction"),
      to: "/account/connections",
    },
    {
      key: "manual",
      text: t("personal.stepManual"),
      action: t("personal.stepManualAction"),
      to: "/account/reports/new",
    },
  ];
  return (
    <Card className="dashboard-start" aria-labelledby={headingId}>
      <div className="dashboard-card-head">
        <h2 id={headingId}>{t("personal.startTitle")}</h2>
      </div>
      <p className="dashboard-muted">{t("personal.startText")}</p>
      <ol className="dashboard-start-steps" aria-label={t("personal.startSteps")}>
        {steps.map((step, index) => (
          <li key={step.key}>
            <span className="dashboard-start-number" aria-hidden="true">
              {index + 1}
            </span>
            <span className="dashboard-start-text">{step.text}</span>
            <Button asChild variant={index === 0 ? "default" : "outline"} size="sm">
              <Link to={step.to}>{step.action}</Link>
            </Button>
          </li>
        ))}
      </ol>
    </Card>
  );
}

/** Phone only (CSS): the way from My overview to the company statistics. */
export function CompanyLinkCard() {
  const { t } = useTranslation("dashboard");
  return (
    <Link to="/account/company" className="card dashboard-company-link">
      <span className="dashboard-company-link-title">{t("personal.companyLink")}</span>
      <span className="dashboard-muted"> · {t("personal.companyLinkSub")}</span>
      <ChevronRight
        size={14}
        strokeWidth={1.8}
        aria-hidden="true"
        focusable="false"
        className="dashboard-company-link-arrow"
      />
    </Link>
  );
}
