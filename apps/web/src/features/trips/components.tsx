import { Flame } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { useSession } from "../../app/Session.js";
import { CatalogNativeName } from "../../shared/catalog-selectors/CatalogNativeName.js";
import {
  accountTimeZone,
  distanceUnit,
  formatQuantity,
  formatUtc,
  type Game,
} from "../../shared/formatting.js";
import { isRateLimited, rateLimitSeconds } from "../../shared/rate-limit.js";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "../../shared/ui/dialog.js";
import { Button, Card } from "../../shared/ui/primitives.js";
import { RateLimitNotice } from "../../shared/ui/rate-limit-notice.js";
import type { AccountFailure } from "../account/transport.js";
import { referenceFields } from "../manual-reports/model.js";
import { OutcomeBadge, RecordingBadge } from "./badges.js";
import { DecisionBadge, GameChip } from "./TripTable.js";
import { type DTO, revisionFields, TripFailure } from "./transport.js";
/** Translation key ("trips" namespace) of a safe failure message; never the raw error. */
export function failureKey(error: unknown) {
  return error instanceof TripFailure && error.status === 410
    ? "expired"
    : error instanceof TripFailure && error.status === 404
      ? "notFound"
      : (error as AccountFailure | null | undefined)?.kind || "unavailable";
}
export function Failure({ error, seconds = 0 }: { error: unknown; seconds?: number }) {
  const { t } = useTranslation("trips");
  if (!error) return null;
  return (
    <div role="alert" className="field-error">
      <p>{t(failureKey(error))}</p>
      {seconds > 0 && <p>{t("wait", { seconds })}</p>}
    </div>
  );
}
/**
 * A read's loading or failure with its Refresh. With `rateLimitNotice` a read still rate limited
 * after its automatic retry explains the wait in a status notice instead of the failure alert.
 */
export function State({
  query,
  refresh,
  rateLimitNotice = false,
}: {
  refresh?: () => unknown;
  query: { isPending: boolean; isError: boolean; error: unknown; refetch: () => unknown };
  rateLimitNotice?: boolean;
}) {
  const { t } = useTranslation("trips");
  return query.isPending ? (
    <p role="status">{t("loading")}</p>
  ) : query.isError ? (
    <>
      {rateLimitNotice && isRateLimited(query.error) ? (
        <RateLimitNotice seconds={rateLimitSeconds(query.error)} />
      ) : (
        <Failure error={query.error} />
      )}
      <Button type="button" variant="outline" onClick={() => void (refresh ?? query.refetch)()}>
        {t("refresh")}
      </Button>
    </>
  ) : null;
}
export function Confirm({
  label,
  guard,
  children,
  onConfirm,
  disabled = false,
  pending = false,
  failure,
  variant = "outline",
  describedBy,
  title,
  description,
  destructiveLabel,
  visible = true,
  dialogClassName,
}: {
  label: string;
  guard: string;
  children: ReactNode;
  onConfirm: () => Promise<unknown>;
  disabled?: boolean;
  pending?: boolean;
  failure?: unknown;
  variant?: "default" | "outline";
  /** Id of text that explains the trigger, for example why it is disabled. */
  describedBy?: string | undefined;
  title?: string;
  description?: string;
  destructiveLabel?: string;
  visible?: boolean;
  dialogClassName?: string;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const { t } = useTranslation("trips"),
    [snapshot, setSnapshot] = useState<{
      guard: string;
      run: () => Promise<unknown>;
      content: ReactNode;
      failure: unknown;
    } | null>(null);
  useEffect(() => {
    if (
      snapshot &&
      (!visible ||
        snapshot.guard !== guard ||
        (failure !== snapshot.failure &&
          (failure as AccountFailure | undefined)?.kind === "conflict"))
    )
      setSnapshot(null);
  }, [guard, failure, snapshot, visible]);
  const cancel = (
    <DialogClose asChild>
      <Button variant="ghost" disabled={pending}>
        {t("cancel")}
      </Button>
    </DialogClose>
  );
  return (
    <Dialog
      open={visible && !!snapshot}
      onOpenChange={(open) => {
        if (!open && !(destructiveLabel && pending)) setSnapshot(null);
      }}
    >
      <DialogTrigger asChild>
        <Button
          ref={trigger}
          type="button"
          variant={variant}
          aria-describedby={describedBy}
          disabled={disabled || (pending && !destructiveLabel)}
          aria-disabled={pending && destructiveLabel ? true : undefined}
          onClick={(event) => {
            // Keep the deletion trigger focusable when a conflict closes the dialog before refresh.
            if (pending) event.preventDefault();
            else setSnapshot({ guard, run: onConfirm, content: children, failure });
          }}
        >
          {label}
        </Button>
      </DialogTrigger>
      <DialogContent
        className={dialogClassName}
        onCloseAutoFocus={(event) => {
          if (
            dialogClassName &&
            (!trigger.current?.isConnected || trigger.current.closest("[hidden]"))
          )
            event.preventDefault();
        }}
      >
        <DialogTitle>{title ?? t("confirmTitle")}</DialogTitle>
        <DialogDescription>{description ?? t("confirmHelp")}</DialogDescription>
        <div className="stack trip-wrap">
          {snapshot?.content}
          <Failure error={destructiveLabel && failure === snapshot?.failure ? null : failure} />
          <div className="trip-actions">
            {destructiveLabel && cancel}
            <Button
              disabled={pending || !snapshot || snapshot.guard !== guard}
              onClick={async () => {
                const result = await snapshot?.run();
                if (result) setSnapshot(null);
              }}
            >
              {pending ? t("loading") : (destructiveLabel ?? t("confirm"))}
            </Button>
            {!destructiveLabel && cancel}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
export function Codes({ values }: { values: string[] }) {
  const { t } = useTranslation("trips");
  return values.length ? (
    <div>
      <span>{t("reasonCodes")}: </span>
      {values.map((c) => (
        <code className="trip-code" key={c}>
          {c}
        </code>
      ))}
    </div>
  ) : null;
}
export function Fields({ values }: { values: Record<string, unknown> }) {
  const { t } = useTranslation("trips");
  return (
    <dl className="trip-facts">
      {Object.entries(values).map(([key, value]) => (
        <div key={key}>
          <dt>{t(key)}</dt>
          <dd>
            {value === null || value === undefined
              ? t("unknown")
              : Array.isArray(value)
                ? value.join(" · ")
                : String(value)}
          </dd>
        </div>
      ))}
    </dl>
  );
}
export function TripSummary({ trip, link = true }: { trip: DTO["TripSummary"]; link?: boolean }) {
  const { t, i18n } = useTranslation("trips"),
    session = useSession(),
    locale = i18n.resolvedLanguage === "en" ? "en" : "ru",
    timezone = accountTimeZone(session.self?.preferences.displayTimezone);
  const label = (value: DTO["CatalogLabel"] | null) => (
    <>
      {value?.label ?? t("unknown")}
      <CatalogNativeName value={value} />
      {value?.englishFallback && (
        <small className="trip-fallback"> · {t("catalogs:fallback")}</small>
      )}
    </>
  );
  return (
    <article className="trip-row">
      <div>
        <div className="trip-actions">
          <GameChip game={trip.game} />
          <DecisionBadge decision={trip.decision} />
          <OutcomeBadge outcome={trip.outcome} />
          <RecordingBadge recording={trip.recording} />
        </div>
        <h2>
          {link ? (
            <Link to={`/account/trips/${trip.id}`}>
              {label(trip.origin)} → {label(trip.destination)}
            </Link>
          ) : (
            <>
              {label(trip.origin)} → {label(trip.destination)}
            </>
          )}
        </h2>
        <p>
          {trip.owner.nickname} · {label(trip.cargo)}
        </p>
        <p>{formatQuantity(trip.actualDistanceM, distanceUnit(trip.game), locale)}</p>
        <small>
          {trip.sourceKinds.map((s) => t(s)).join(" + ")} · {t("version")} {trip.version}
        </small>
      </div>
      <div>
        <strong>{t("reportingAt")}</strong>
        <p>{formatUtc(trip.reportingAt, locale, timezone)}</p>
        <p>{t(trip.reportingBasis ?? "unknown")}</p>
        <small>{timezone}</small>
      </div>
    </article>
  );
}
export function RecordedTelemetryFields({
  telemetry,
}: {
  telemetry: DTO["EffectiveTripFacts"]["recordedTelemetry"];
}) {
  const { t } = useTranslation("trips");
  return (
    <>
      {(
        [
          ["recordedJobType", "telemetryJob", telemetry?.jobType],
          ["recordedGameMode", "telemetryMode", telemetry?.gameMode],
          ["recordedHardModeResult", "telemetryAudit", telemetry?.hardModeResult],
        ] as const
      ).map(([label, category, value]) => (
        <div key={label}>
          <dt>
            {label === "recordedHardModeResult" && (
              <Flame size={12} strokeWidth={1.8} aria-hidden="true" />
            )}{" "}
            {t(label)}
          </dt>
          <dd>{t(value && value !== "unknown" ? `${category}_${value}` : "recordedUnknown")}</dd>
        </div>
      ))}
    </>
  );
}
export function EffectiveFacts({
  facts,
  game,
}: {
  facts: DTO["EffectiveTripFacts"] | null | undefined;
  game: Game;
}) {
  const { t, i18n } = useTranslation("trips"),
    session = useSession(),
    locale = i18n.resolvedLanguage === "en" ? "en" : "ru",
    timezone = accountTimeZone(session.self?.preferences.displayTimezone);
  const recorded = (
    <dl className="trip-facts">
      <RecordedTelemetryFields telemetry={facts?.recordedTelemetry} />
    </dl>
  );
  if (!facts)
    return (
      <>
        <p>{t("partial")}</p>
        {recorded}
      </>
    );
  return (
    <Card className="stack">
      <h2>{t("facts")}</h2>
      <Fields
        values={{
          factRevisionId: facts.factRevisionId,
          actualStartAt: formatUtc(facts.actualStartAt, locale, timezone),
          actualCompletedAt: formatUtc(facts.actualCompletedAt, locale, timezone),
          actualDistanceDisplay: formatQuantity(facts.actualDistanceM, distanceUnit(game), locale),
          plannedDistanceM: formatQuantity(facts.plannedDistanceM, distanceUnit(game), locale),
          cargoMassDisplay: formatQuantity(facts.cargoMassKg, "t", locale),
        }}
      />
      {recorded}
      <p>{t("basisTime", { timezone })}</p>
      {(["origin", "destination", "cargo"] as const).map((k) => (
        <div key={k}>
          <strong>{t(k)}</strong>
          <Fields values={facts[k] ?? { [k]: null }} />
        </div>
      ))}
      {facts.trailers.map((pin, i) => (
        <div key={pin?.entityId ?? `unknown-${i}`}>
          <strong>
            {t("trailerType")} {i + 1}
          </strong>
          <Fields values={pin ?? { trailerType: null }} />
        </div>
      ))}
      {(!facts.ruleContextComplete ||
        !facts.wholeTripDistanceSupported ||
        !facts.trailersComplete) && <p>{t("partial")}</p>}
    </Card>
  );
}
export function Revision({
  revision,
  previous,
  hideReferenceFields = false,
}: {
  revision: DTO["ManualRevisionRead"];
  previous?: DTO["ManualRevisionRead"];
  hideReferenceFields?: boolean;
}) {
  const { t } = useTranslation("trips"),
    fields = revisionFields(revision),
    lineage = "reportId" in revision ? revision.reportId : null,
    prior =
      previous &&
      lineage &&
      "reportId" in previous &&
      previous.reportId === lineage &&
      previous.number === revision.number - 1
        ? revisionFields(previous)
        : null;
  const selection = (value: DTO["ManualCatalogSelection"]) =>
    value.status === "resolved"
      ? value.entityId
      : [value.label, t(value.reasonCode), value.locale, value.context].filter(Boolean).join(" · ");
  const display = (v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? selection(v as DTO["ManualCatalogSelection"])
      : Array.isArray(v)
        ? v.join(" · ")
        : v === null
          ? t("unknown")
          : String(v);
  return (
    <section className="stack trip-revision">
      <h3>
        {t("revision")} {revision.number}
      </h3>
      <Fields
        values={{
          report: lineage,
          reviewedRevisionId: revision.id,
          submittedAt: revision.submittedAt,
        }}
      />
      {(!lineage || (revision.number > 1 && !prior)) && <p>{t("comparisonUnavailable")}</p>}
      {Object.entries(fields)
        .filter(([key]) => !hideReferenceFields || !referenceFields.some((name) => name === key))
        .map(([k, v]) => (
          <div key={k}>
            <strong>{t(k)}: </strong>
            <span>{display(v)}</span>
            {prior && JSON.stringify(prior[k as keyof typeof prior]) !== JSON.stringify(v) && (
              <p className="trip-change">
                {t("compare")}: <del>{display(prior[k as keyof typeof prior])}</del> →{" "}
                <ins>{display(v)}</ins>
              </p>
            )}
          </div>
        ))}
    </section>
  );
}
