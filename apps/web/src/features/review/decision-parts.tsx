import { useQueryClient } from "@tanstack/react-query";
import { Check, Pencil, PenLine, TriangleAlert, Undo2, X } from "lucide-react";
import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSession } from "../../app/Session.js";
import { CatalogNativeName } from "../../shared/catalog-selectors/CatalogNativeName.js";
import {
  type Game,
  itemSchema,
  type Kind,
  listOfKind,
} from "../../shared/catalog-selectors/contracts.js";
import { useCatalogQuery } from "../../shared/catalog-selectors/queries.js";
import {
  accountTimeZone,
  distanceUnit,
  formatQuantity,
  formatUtc,
} from "../../shared/formatting.js";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "../../shared/ui/dialog.js";
import { Badge, Button } from "../../shared/ui/primitives.js";
import { AccountFailure } from "../account/transport.js";
import { evidenceContent } from "../manual-reports/fields.js";
import { QualificationCheckList, ruleTexts } from "../qualifications/QualificationCheckList.js";
import { Confirm, Failure, Fields, RecordedTelemetryFields } from "../trips/components.js";
import { useTripCommand } from "../trips/queries.js";
import { DecisionBadge } from "../trips/TripTable.js";
import { type DTO, TripFailure } from "../trips/transport.js";
import { stagedDecisionInput } from "./dispatch-model.js";
import {
  acceptConfirmation,
  type Choice,
  confirmationDistanceKey,
  type DiffRow,
  decisionBody,
  decisionChoices,
  decisionState,
  diffRows,
  type HistoryItem,
  type ProposalMode,
  previousRevision,
  proposalBody,
  type ReviewData,
  reviewQuantity,
} from "./review-model.js";

type Locale = "ru" | "en";
function useLocale(): Locale {
  const { i18n } = useTranslation();
  return i18n.resolvedLanguage === "en" ? "en" : "ru";
}

/** One panel section with its own heading. */
export function ReviewSection({
  title,
  note,
  className,
  children,
}: {
  title: string;
  note?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section className={`review-section${className ? ` ${className}` : ""}`} aria-labelledby={id}>
      <div className="review-section-head">
        <h3 id={id}>{title}</h3>
        {note && <span className="review-section-note">{note}</span>}
      </div>
      {children}
    </section>
  );
}

/** A reason code in words when it has a translation, otherwise the code itself. */
export function CodeLabel({ code }: { code: string }) {
  const { t, i18n } = useTranslation("trips");
  return i18n.exists(`trips:code_${code}`) ? (
    t(`code_${code}`)
  ) : (
    <code className="review-break">{code}</code>
  );
}

/** Stage 3 decision badge: "Needs fixes" only for a return for fixes, never a final rejection. */
export function DispatchDecisionBadge({
  decision,
  returned,
}: {
  decision: DTO["TripSummary"]["decision"];
  returned: boolean;
}) {
  const { t } = useTranslation("trips");
  return decision === "rejected" && returned ? (
    <Badge tone="warn" icon={Pencil} className="trips-decision" data-decision={decision}>
      {t("status_needs_fix")}
    </Badge>
  ) : (
    <DecisionBadge decision={decision} />
  );
}

/** Localized label of a pinned catalog entity; the canonical ID stays available as text. */
export function EntityLabel({
  entityId,
  game,
  kind,
}: {
  entityId: string;
  game: Game;
  kind: Kind;
}) {
  const { t } = useTranslation("trips"),
    locale = useLocale(),
    query = useCatalogQuery(
      ["review-entity", kind, entityId, locale],
      `/catalogs/${listOfKind[kind]}/${entityId}?locale=${locale}`,
      itemSchema,
    ),
    entity = query.data?.data.data,
    valid = entity?.id === entityId && entity.game === game;
  return (
    <span className="review-entity">
      {valid ? entity.display.label : query.isPending ? t("loading") : t("unknownEntity")}
      {valid && <CatalogNativeName value={entity.display} />}
      {valid && entity.display.englishFallback && (
        <small className="trip-fallback"> · {t("catalogs:fallback")}</small>
      )}
      {valid && entity.display.hidden && (
        <small className="trip-fallback"> · {t("catalogs:hidden")}</small>
      )}
      <span className="visually-hidden"> {entityId}</span>
    </span>
  );
}

/** Why the trip waits for staff: the trip's stored review reasons, localized where known. */
export function HoldReasons({ codes }: { codes: readonly string[] }) {
  const { t } = useTranslation("trips");
  if (!codes.length) return null;
  return (
    <p className="review-hold">
      <strong>{t("heldBecause")}:</strong>{" "}
      {codes.map((code, index) => (
        <span key={code}>
          {index > 0 && " · "}
          <CodeLabel code={code} />
        </span>
      ))}
    </p>
  );
}

/**
 * Compact effective facts of the trip (telemetry or confirmed manual facts). Unknown values read
 * as unavailable and are never shown as zero.
 */
export function TripFacts({
  facts,
  game,
  showRecordedTelemetry = true,
}: {
  facts: DTO["EffectiveTripFacts"] | null | undefined;
  game: Game;
  showRecordedTelemetry?: boolean;
}) {
  const { t } = useTranslation("trips"),
    locale = useLocale(),
    session = useSession(),
    timezone = accountTimeZone(session.self?.preferences.displayTimezone);
  if (!facts)
    return (
      <ReviewSection title={t("tripFacts")}>
        <p className="review-muted">{t("partial")}</p>
        {showRecordedTelemetry && (
          <dl className="review-facts">
            <RecordedTelemetryFields telemetry={undefined} />
          </dl>
        )}
      </ReviewSection>
    );
  const pin = (value: DTO["EffectiveCatalogPin"] | null, kind: Kind) =>
    value ? <EntityLabel entityId={value.entityId} game={game} kind={kind} /> : t("unknown");
  const rows: [string, ReactNode][] = [
    ["origin", pin(facts.origin, "city")],
    ["destination", pin(facts.destination, "city")],
    ["cargo", pin(facts.cargo, "cargo")],
    ["cargoMassDisplay", reviewQuantity(facts.cargoMassKg, "t", locale)],
    [
      "trailersList",
      facts.trailers.length
        ? facts.trailers.map((trailer, index) => (
            // Trailer order is the fact order; an unknown slot has no entity ID to key by.
            // biome-ignore lint/suspicious/noArrayIndexKey: positional trailer slots
            <span key={index}>
              {index > 0 && ", "}
              {pin(trailer, "trailer")}
            </span>
          ))
        : t("unknown"),
    ],
    ["actualDistanceDisplay", reviewQuantity(facts.actualDistanceM, distanceUnit(game), locale)],
    ["plannedDistanceM", reviewQuantity(facts.plannedDistanceM, distanceUnit(game), locale)],
    ["actualStartAt", formatUtc(facts.actualStartAt, locale, timezone)],
    ["actualCompletedAt", formatUtc(facts.actualCompletedAt, locale, timezone)],
  ];
  return (
    <ReviewSection title={t("tripFacts")} note={t("factsSource", { source: t(facts.provider) })}>
      <dl className="review-facts">
        {rows.map(([key, value]) => (
          <div key={key}>
            <dt>{t(key)}</dt>
            <dd>{value}</dd>
          </div>
        ))}
        {showRecordedTelemetry && <RecordedTelemetryFields telemetry={facts.recordedTelemetry} />}
      </dl>
      {(!facts.ruleContextComplete ||
        !facts.wholeTripDistanceSupported ||
        !facts.trailersComplete) && <p className="review-muted">{t("partial")}</p>}
    </ReviewSection>
  );
}

const catalogKind: Partial<Record<DiffRow["field"], Kind>> = {
  origin: "city",
  destination: "city",
  cargo: "cargo",
  trailerType: "trailer",
};
function FieldValue({
  field,
  value,
  game,
}: {
  field: DiffRow["field"];
  value: DiffRow["current"];
  game: Game;
}) {
  const { t } = useTranslation("trips"),
    locale = useLocale(),
    kind = catalogKind[field];
  if (kind && value && typeof value === "object" && !Array.isArray(value)) {
    const selection = value as DTO["ManualCatalogSelection"];
    return selection.status === "resolved" ? (
      <EntityLabel entityId={selection.entityId} game={game} kind={kind} />
    ) : (
      <>
        {selection.label} <small className="review-muted">· {t(selection.reasonCode)}</small>
      </>
    );
  }
  if (field === "game" && typeof value === "string") return value.toUpperCase();
  if (field === "cargoMassKg" && typeof value === "string")
    return formatQuantity(value, "t", locale);
  if (field === "actualDistanceM" && typeof value === "string")
    return formatQuantity(value, distanceUnit(game), locale);
  if (field === "eventId")
    return typeof value === "string" ? <code className="review-break">{value}</code> : t("noEvent");
  if (field === "comment")
    return typeof value === "string" ? (
      <span className="review-multiline">{value}</span>
    ) : (
      t("noComment")
    );
  if (field === "evidenceIds" && Array.isArray(value))
    return t("screenshotCount", { count: value.length });
  return value === null || value === undefined ? t("unknown") : String(value);
}

const fieldLabel: Record<DiffRow["field"], string> = {
  game: "game",
  origin: "origin",
  destination: "destination",
  cargo: "cargo",
  cargoMassKg: "cargoMassDisplay",
  trailerType: "trailerType",
  actualDistanceM: "actualDistanceDisplay",
  eventId: "eventId",
  comment: "commentField",
  evidenceIds: "evidence",
};

/** The reviewed revision beside the previous revision of the same report, if one is proven. */
export function RevisionDiff({
  revision,
  revisions,
  game,
}: {
  revision: DTO["ManualRevisionRead"];
  revisions: { isPending: boolean; isError: boolean; items: DTO["ManualRevisionRead"][] };
  game: Game;
}) {
  const { t } = useTranslation("trips"),
    previous = revisions.isError ? null : previousRevision(revision, revisions.items),
    rows = diffRows(revision, previous),
    later = revision.number > 1;
  const note = !later
    ? t("firstSubmission")
    : previous
      ? t("comparedWith", { number: previous.number })
      : revisions.isPending
        ? t("loading")
        : revisions.isError
          ? t("revisionsFailed")
          : t("comparisonUnavailable");
  return (
    <ReviewSection title={t("reportData")} note={note}>
      <table className="review-diff" data-compared={previous ? "true" : undefined}>
        <thead>
          <tr>
            <th scope="col">{t("field")}</th>
            <th scope="col">{t("currentColumn", { number: revision.number })}</th>
            {previous && <th scope="col">{t("previousColumn", { number: previous.number })}</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.field} data-changed={row.changed ? "true" : undefined}>
              <th scope="row">{t(fieldLabel[row.field])}</th>
              <td>
                <FieldValue field={row.field} value={row.current} game={game} />
                {row.changed && (
                  <Badge tone="info" icon={PenLine} className="review-changed">
                    {t("changed")}
                  </Badge>
                )}
              </td>
              {previous && (
                <td className="review-previous">
                  <FieldValue field={row.field} value={row.previous ?? null} game={game} />
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </ReviewSection>
  );
}

/** Image of one evidence item, loaded on demand while its dialog is open. */
function EvidenceImage({ item, label }: { item: DTO["Evidence"]; label: string }) {
  const { t } = useTranslation("trips"),
    session = useSession(),
    client = useQueryClient(),
    [state, setState] = useState<{ url: string | null; error: unknown }>({
      url: null,
      error: null,
    }),
    access = useRef({ session, client }),
    { id, contentType, byteLength } = item;
  useLayoutEffect(() => {
    access.current = { session, client };
  });
  useEffect(() => {
    const controller = new AbortController();
    let url: string | null = null;
    evidenceContent({ id, contentType, byteLength }, controller.signal).then(
      (blob) => {
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setState({ url, error: null });
      },
      async (error: unknown) => {
        if (controller.signal.aborted) return;
        setState({ url: null, error });
        const current = access.current;
        if (error instanceof AccountFailure && error.kind === "unauthorized")
          await current.session.confirmSessionLoss(controller.signal);
        if (error instanceof AccountFailure && error.kind === "forbidden") {
          current.client.removeQueries({
            type: "inactive",
            predicate: (query) => query.meta?.private === true,
          });
          await current.session.refresh();
        }
      },
    );
    // Closing the viewer aborts a pending read and revokes the object URL.
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [id, contentType, byteLength]);
  if (state.error)
    return (
      <p className="field-error">
        {t(
          state.error instanceof TripFailure && state.error.status === 410
            ? "expiredShort"
            : "imageUnavailable",
        )}
      </p>
    );
  if (!state.url) return <p>{t("loading")}</p>;
  return <img className="review-evidence-image" src={state.url} alt={label} />;
}

export function EvidenceViewer({ item, number }: { item: DTO["Evidence"]; number: number }) {
  const { t } = useTranslation("trips"),
    [open, setOpen] = useState(false),
    label = t("evidenceNumber", { number });
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="xs" className="review-view">
          {t("view")}
          <span className="visually-hidden"> {label}</span>
        </Button>
      </DialogTrigger>
      <DialogContent>
        <div className="review-evidence-viewer">
          <DialogTitle>{label}</DialogTitle>
          <DialogDescription className="review-break">{item.originalName}</DialogDescription>
          {open && <EvidenceImage item={item} label={label} />}
          <DialogClose asChild>
            <Button type="button" variant="outline">
              {t("closeViewer")}
            </Button>
          </DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Private screenshots of the report; images load only when a reviewer opens one. */
export function EvidenceList({ evidence }: { evidence: DTO["Evidence"][] }) {
  const { t } = useTranslation("trips");
  return (
    <ReviewSection title={t("evidenceTitle")} note={t("evidenceNote")}>
      {evidence.length ? (
        <ul className="review-evidence">
          {evidence.map((item, index) => (
            <li key={item.id}>
              <span className="review-evidence-name">
                <strong className="review-break">{item.originalName}</strong>
                <small className="review-muted">
                  {t(item.state === "expired" ? "expiredShort" : item.state)}
                </small>
              </span>
              {item.state === "ready" && <EvidenceViewer item={item} number={index + 1} />}
            </li>
          ))}
        </ul>
      ) : (
        <p className="review-muted">{t("noEvidence")}</p>
      )}
    </ReviewSection>
  );
}

/** The five level limits applied to the reviewed fact: the decision snapshot or a live check. */
export function ReviewQualificationCheck({
  check,
  game,
}: {
  check: DTO["QualificationCheck"];
  game: Game;
}) {
  return (
    <section className="review-section review-qualification">
      <QualificationCheckList check={check} game={game} headingLevel={3} />
    </section>
  );
}

/** Submitted revisions and decisions, newest first, with reviewer and over-limit marker. */
export function ReviewHistory({
  items,
  timezone,
  staged = false,
}: {
  items: HistoryItem[];
  timezone: string;
  staged?: boolean;
}) {
  const { t } = useTranslation("trips"),
    locale = useLocale();
  return (
    <ReviewSection title={t("reviewHistory")}>
      {items.length ? (
        <ol className="review-history">
          {items.map((item) => (
            <li
              key={`${item.kind}-${item.id}`}
              data-kind={item.kind}
              data-outcome={item.kind === "decision" ? item.outcome : undefined}
            >
              <span className="review-history-title">
                <strong>
                  {item.kind === "revision"
                    ? t("revisionSubmitted", { number: item.number })
                    : t(
                        item.outcome === "rejected" && item.returned
                          ? "history_returned"
                          : `outcome_${item.outcome}`,
                      )}
                </strong>
                {item.kind === "decision" && item.overLimits && (
                  <Badge tone="warn" icon={TriangleAlert} className="review-marker">
                    {t("overLimitsMarker")}
                  </Badge>
                )}
              </span>
              <span className="review-muted">
                {item.kind === "decision" && (
                  <>
                    <span className="review-break">{item.reviewer ?? t("system")}</span>
                    {" · "}
                  </>
                )}
                {formatUtc(item.at, locale, timezone)}
              </span>
              {item.kind === "decision" && item.reason && (
                <p className="review-multiline">
                  {t("reasonQuote")} {item.reason}
                </p>
              )}
            </li>
          ))}
        </ol>
      ) : (
        <p className="review-muted">{t("noHistory")}</p>
      )}
    </ReviewSection>
  );
}

function LimitList({
  id,
  rules,
  game,
}: {
  id?: string;
  rules: DTO["QualificationRuleCheck"][];
  game: Game;
}) {
  const { t } = useTranslation("qualifications"),
    locale = useLocale();
  return (
    <ul id={id} className="review-limits">
      {rules.map((rule) => {
        const text = ruleTexts(t, rule, locale, distanceUnit(game));
        return (
          <li key={rule.rule}>
            {text.label}: {t("observed", { value: text.observed })} ·{" "}
            {t("limit", { value: text.limit })}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Warnings of a direct accept that confirms facts the telemetry did not verify (VTC-173): which
 * source gaps it clears, the measured distance to be credited and the recorded times it keeps.
 */
function AcceptConfirmation({
  confirmation,
  distanceKey,
  game,
}: {
  confirmation: DTO["ReviewAcceptanceConfirmation"];
  game: Game;
  distanceKey: ReturnType<typeof confirmationDistanceKey>;
}) {
  const { t } = useTranslation("trips"),
    locale = useLocale(),
    session = useSession(),
    timezone = accountTimeZone(session.self?.preferences.displayTimezone);
  return (
    <div className="review-note review-confirmation" role="note" data-note="accept-confirmation">
      <p className="review-over-title">
        <TriangleAlert size={14} strokeWidth={1.8} aria-hidden="true" />
        {t("confirmationTitle")}
      </p>
      <ul>
        {confirmation.reasonCodes.map((code) => (
          <li key={code}>
            <CodeLabel code={code} />
          </li>
        ))}
      </ul>
      <p data-credited>
        {t(distanceKey, {
          distance: reviewQuantity(confirmation.creditedDistanceM, distanceUnit(game), locale),
        })}
      </p>
      <dl className="review-facts">
        <div>
          <dt>{t("actualStartAt")}</dt>
          <dd>
            <time dateTime={confirmation.actualStartAt}>
              {formatUtc(confirmation.actualStartAt, locale, timezone)}
            </time>
          </dd>
        </div>
        <div>
          <dt>{t("actualCompletedAt")}</dt>
          <dd>
            <time dateTime={confirmation.actualCompletedAt}>
              {formatUtc(confirmation.actualCompletedAt, locale, timezone)}
            </time>
          </dd>
        </div>
      </dl>
    </div>
  );
}

/**
 * Accept, return for fixes or reject the visible revision. The form mirrors the server's review
 * read: own reports get a note and no controls, unavailable acceptance is explained, an over-limit
 * acceptance needs an explicit confirmation that resets whenever the review version changes, and a
 * return is offered only when something is correctable. With a pending proposal the form decides
 * the proposal (and with it the trip) instead (VTC-169).
 */
export function DecisionForm({
  tripId,
  review,
  etag,
  staged = false,
  proposal = null,
}: {
  tripId: string;
  review: ReviewData;
  etag: string | null;
  staged?: boolean;
  proposal?: ProposalMode | null;
}) {
  const { t } = useTranslation("trips"),
    command = useTripCommand(),
    [choice, setChoice] = useState<Choice | null>(null),
    [reason, setReason] = useState(""),
    [confirmation, setConfirmation] = useState<{ etag: string | null; value: boolean }>({
      etag: null,
      value: false,
    }),
    [success, setSuccess] = useState(false),
    heading = useRef<HTMLHeadingElement>(null),
    headingId = useId(),
    visibleId = useId(),
    unavailableId = useId(),
    limitsId = useId(),
    blockerId = useId(),
    choiceHelpId = useId();
  // The checkbox confirms the limits of one review version; a refreshed review needs a new tick.
  const confirmed = confirmation.value && confirmation.etag === etag,
    state = decisionState({
      review,
      choice,
      reason,
      confirmed,
      seconds: command.seconds,
      optionalAcceptReason: staged,
      proposal,
    }),
    { choices, canReturn } = decisionChoices(review, proposal),
    // Declining another proposal, or one on an accepted trip, keeps the trip decision.
    declineOnly = !!proposal && !(proposal.authored && review.trip.summary.decision !== "accepted"),
    // A proposal is accepted on its derived revision; an old-format request never.
    acceptMode = proposal
      ? proposal.oldFormat
        ? "unavailable"
        : (review.correctionReview?.proposalAcceptance ?? review.acceptance).mode
      : review.acceptance.mode,
    unavailable = acceptMode === "unavailable",
    confirms = acceptConfirmation(review, proposal),
    decided = ["accepted", "rejected"].includes(review.trip.summary.decision);
  // A closing confirmation returns focus to its trigger, which may be disabled by then (for
  // example after a conflict reset the checkbox). Only if focus fell back to the document, move
  // it to the decision heading.
  useEffect(() => {
    if (!success && !command.failure) return;
    const timer = window.setTimeout(() => {
      const active = document.activeElement;
      if (!active || active === document.body) heading.current?.focus({ preventScroll: true });
    }, 50);
    return () => window.clearTimeout(timer);
  }, [success, command.failure]);
  const title = (
    <h3 id={headingId} ref={heading} tabIndex={-1}>
      {t(decided ? "newDecision" : "decisionTitle")}
    </h3>
  );
  if (state.blocker === "self")
    return (
      <section className="review-section review-form" aria-labelledby={headingId}>
        {title}
        <p className="review-note" role="note">
          {t("selfReview")}
        </p>
      </section>
    );
  if (state.blocker === "blocked")
    return (
      <section className="review-section review-form" aria-labelledby={headingId}>
        {title}
        <div className="review-note">
          <p>{t("blocked")}</p>
          {review.blockedReasonCodes.length > 0 && (
            <ul>
              {review.blockedReasonCodes.map((code) => (
                <li key={code}>
                  <CodeLabel code={code} />
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    );
  const body = choice ? decisionBody({ review, choice, reason, confirmed }) : null,
    proposed = choice && proposal ? proposalBody({ review, proposal, choice, reason }) : null,
    overLimits = !proposal && body?.confirmOverLimits === true,
    // Stage 3 lets an acceptance go without a note; a return, rejection or proposal needs one.
    reasonOptional = staged && choice === "accept" && !proposal,
    reasonInvalid = staged && !!choice && choice !== "accept" && !reason.trim();
  function pick(next: Choice) {
    if (next === "accept" && unavailable) return;
    setChoice(next);
    setSuccess(false);
  }
  const choiceLabel = (value: Choice) =>
    value === "accept"
      ? t("chooseAccept")
      : value === "return"
        ? t("chooseReturn")
        : t(declineOnly ? "chooseDecline" : "chooseReject");
  const submitLabel = !choice
    ? t("recordDecision")
    : proposal
      ? t(
          choice === "accept"
            ? "approve"
            : choice === "return"
              ? "returnTrip"
              : declineOnly
                ? "rejectProposal"
                : "reject",
        )
      : t(choice === "return" ? "returnTrip" : choice);
  const blockerText =
    state.blocker && state.blocker !== "wait"
      ? t(
          staged && state.blocker === "choice"
            ? "dispatchChooseDecision"
            : staged && state.blocker === "unavailable"
              ? "dispatchAcceptUnavailable"
              : `blocker_${state.blocker}`,
        )
      : null;
  const icon = { accept: Check, return: Undo2, reject: X } as const;
  return (
    <section className="review-section review-form" aria-labelledby={headingId}>
      {title}
      {review.correctionReview?.blockedOnlyByEditable && !proposal && (
        <p className="review-note" role="note" data-note="author-can-fix">
          {t("authorCanFix")}
        </p>
      )}
      {confirms && (
        <AcceptConfirmation
          confirmation={confirms}
          distanceKey={confirmationDistanceKey(review)}
          game={review.trip.summary.game}
        />
      )}
      <fieldset className="review-choice" aria-labelledby={headingId} data-choices={choices.length}>
        {choices.map((value) => {
          const Icon = icon[value];
          return (
            <button
              key={value}
              type="button"
              id={`review-choice-${value}`}
              className="review-choice-item"
              data-choice={value}
              aria-pressed={choice === value}
              aria-disabled={(value === "accept" && unavailable) || undefined}
              aria-describedby={value === "accept" && unavailable ? unavailableId : undefined}
              onClick={() => pick(value)}
            >
              <Icon size={14} strokeWidth={1.8} aria-hidden="true" focusable="false" />{" "}
              {choiceLabel(value)}
            </button>
          );
        })}
      </fieldset>
      {(choice === "return" || (choice === "reject" && !declineOnly)) && (
        <small id={choiceHelpId} className="review-muted" data-help={choice}>
          {t(choice === "return" ? "returnHelp" : "rejectFinalHelp")}
        </small>
      )}
      {!canReturn && !proposal && review.correctionReview && (
        <small className="review-muted" data-note="return-unavailable">
          {t("returnUnavailable")}
        </small>
      )}
      {unavailable && (
        <div id={unavailableId} className="review-note">
          {state.blockedCodes.length ? (
            <>
              <p>
                {t(
                  proposal
                    ? "correctionAcceptUnavailable"
                    : staged
                      ? "dispatchAcceptUnavailable"
                      : "acceptUnavailable",
                )}
              </p>
              <ul>
                {state.blockedCodes.map((code) => (
                  <li key={code}>
                    <CodeLabel code={code} />
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p>
              {t(
                proposal?.oldFormat
                  ? "oldFormatHelp"
                  : staged
                    ? "dispatchAcceptUnavailable"
                    : "blocker_unavailable",
              )}
            </p>
          )}
        </div>
      )}
      <div className="review-field">
        <label htmlFor="review-reason">
          {t(
            reasonOptional
              ? "dispatchOptionalNote"
              : choice === "return"
                ? "dispatchReturnReason"
                : state.reasonLabel === "rejection"
                  ? "reasonRejection"
                  : "reasonNote",
          )}
        </label>
        <textarea
          id="review-reason"
          className="input"
          required={!reasonOptional}
          aria-invalid={reasonInvalid || undefined}
          maxLength={2048}
          aria-describedby={reasonInvalid ? `${visibleId} ${blockerId}` : visibleId}
          value={reason}
          onChange={(event) => {
            setReason(event.target.value);
            setSuccess(false);
          }}
        />
        <small id={visibleId} className="review-muted">
          {t(reasonOptional ? "dispatchNoteVisible" : "reasonVisible")}
        </small>
        {reasonInvalid && (
          <small id={blockerId} className="field-error" role="alert">
            {t("dispatchReturnReasonRequired")}
          </small>
        )}
      </div>
      {state.needsConfirmation && (
        <fieldset className="review-over-limits">
          <legend className="review-over-title">
            <TriangleAlert size={14} strokeWidth={1.8} aria-hidden="true" />
            {t("overTitle")}
          </legend>
          <LimitList id={limitsId} rules={state.exceeded} game={review.trip.summary.game} />
          <p className="review-muted">{t("overHelp")}</p>
          <label className="review-check-option">
            <input
              type="checkbox"
              id="review-confirm-limits"
              aria-describedby={limitsId}
              checked={confirmed}
              onChange={(event) => {
                setConfirmation({ etag, value: event.target.checked });
                setSuccess(false);
              }}
            />
            {t("overConfirm")}
          </label>
        </fieldset>
      )}
      <Failure error={command.failure} seconds={command.seconds} />
      {success && <p role="status">{t("success")}</p>}
      <div className="review-submit">
        <Confirm
          label={submitLabel}
          variant="default"
          guard={JSON.stringify([
            etag,
            proposal?.proposal.revisionId,
            body?.reviewedRevisionId,
            review.factRevisionId,
            reason,
            choice,
            confirmed,
            overLimits,
          ])}
          disabled={!state.canSubmit || ((staged || !!proposal) && !etag)}
          pending={command.pending}
          failure={command.failure}
          describedBy={blockerText ? blockerId : undefined}
          onConfirm={async () => {
            if (proposal) {
              if (!proposed || !etag) return;
              const r = await command.run(
                `/trips/${tripId}/proposals/${proposal.proposal.id}/decisions`,
                proposed,
                "EnvelopeTripProposalDecision",
                etag,
              );
              if (r) setSuccess(true);
              return r;
            }
            if (!body || (staged && !etag)) return;
            const r = await command.run(
              `/trips/${tripId}/decisions${staged ? "?view=stage3" : ""}`,
              staged ? stagedDecisionInput(body) : body,
              "EnvelopeDecision",
              etag,
            );
            if (r) setSuccess(true);
            return r;
          }}
        >
          <div className="review-confirm">
            <Fields
              values={{
                decision: choice ? choiceLabel(choice) : null,
                version: review.trip.summary.version,
                reviewedRevisionId: proposal
                  ? proposal.proposal.revisionId
                  : body?.reviewedRevisionId,
                factRevisionId: review.factRevisionId,
              }}
            />
            {overLimits && (
              <>
                <p>
                  <strong>{t("overLimitsMarker")}</strong>
                </p>
                <LimitList rules={state.exceeded} game={review.trip.summary.game} />
              </>
            )}
            <p className="review-multiline">{reason}</p>
          </div>
        </Confirm>
        {blockerText && !reasonInvalid && (
          <small id={blockerId} className="review-muted">
            {blockerText}
          </small>
        )}
      </div>
      <p className="review-muted">{t("revisionNote")}</p>
    </section>
  );
}
