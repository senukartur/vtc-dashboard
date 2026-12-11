// Totals over both games stay in kilometres; the per-game split shows each game in its own unit.
import { distanceUnit, formatQuantity, type Game, type Locale } from "./formatting.js";

export type GameDistance = { game: Game; actualDistanceM: string };

const gameName: Record<Game, string> = { ets2: "ETS2", ats: "ATS" };

/** "ETS2 1 200 км", "ATS 300 mi": one game's distance in that game's unit. */
export function gameDistanceText(item: GameDistance, locale: Locale) {
  return `${gameName[item.game]} ${formatQuantity(item.actualDistanceM, distanceUnit(item.game), locale)}`;
}

/** Both games' split, or null unless the totals cover both (a filtered total is one game). */
export function bothGames<T extends GameDistance>(byGame: readonly T[] | undefined) {
  const ets2 = byGame?.find((item) => item.game === "ets2");
  const ats = byGame?.find((item) => item.game === "ats");
  return ets2 && ats ? ([ets2, ats] as const) : null;
}

const tip = {
  ru: {
    label: "Как считается общий пробег",
    title: "Пробег обеих игр",
    text: "Общий итог в километрах: мили ATS пересчитаны (1 миля = 1,609344 км). Каждая игра отдельно показана в своих единицах.",
  },
  en: {
    label: "How the combined distance is counted",
    title: "Distance of both games",
    text: "The combined total is in kilometres: ATS miles are converted (1 mi = 1.609344 km). Each game on its own shows its own unit.",
  },
} as const;

/** The ⓘ label, title and text of a total over both games. */
export function mixedDistanceTip(locale: Locale) {
  return tip[locale];
}
