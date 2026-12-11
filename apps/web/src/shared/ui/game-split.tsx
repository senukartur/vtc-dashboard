import type { Locale } from "../formatting.js";
import { type GameDistance, gameDistanceText, mixedDistanceTip } from "../game-distance.js";
import { InfoTip } from "./info-tip.js";
import "./game-split.css";

/** "ETS2 1 200 км · ATS 300 миль"; a narrow container wraps only between the games. */
export function GameDistanceSplit({
  byGame,
  locale,
}: {
  byGame: readonly [GameDistance, GameDistance];
  locale: Locale;
}) {
  const [first, second] = byGame;
  return (
    <>
      <span className="game-split-part">{gameDistanceText(first, locale)}</span>
      {" · "}
      <span className="game-split-part">{gameDistanceText(second, locale)}</span>
    </>
  );
}

/** The info tip next to a total over both games. */
export function MixedDistanceTip({ locale }: { locale: Locale }) {
  const text = mixedDistanceTip(locale);
  return (
    <InfoTip label={text.label} title={text.title}>
      <p>{text.text}</p>
    </InfoTip>
  );
}
