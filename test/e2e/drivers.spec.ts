import type { Locator, Page, TestInfo } from "@playwright/test";
import {
  alphaId,
  betaId,
  formerId,
  levelId,
  qualificationsFixture,
  selfId,
  topId,
  tripsFixture,
  unknownId,
} from "./support/drivers-fixtures.ts";
import { mockDriverRoutes, profileRequests } from "./support/drivers-ui.ts";
import { browserCase, expect, test } from "./support/fixtures.ts";
import { switchLanguage } from "./support/locale.ts";

const memberCapabilities = [
  "company.read",
  "events.respond",
  "trips.read_own_private",
  "trips.submit_own",
];

async function open(page: Page, memberId: string, clock = "2026-11-15T12:00:00Z") {
  // Fixed clock: by default the rolling window is Dec 2025 – Nov 2026.
  await page.clock.setFixedTime(new Date(clock));
  await page.goto(`/account/drivers/${memberId}`);
}
const main = (page: Page) => page.getByRole("main");
const kpis = (page: Page) => page.getByRole("region", { name: /^(Driver statistics|Показатели)/ });
/** Total, trips, average trip and the last 30 days: profile values that ignore the game filter. */
const kpiValues = (page: Page) => kpis(page).getByRole("definition");
const alphaKpis = ["64,585.25 km", "253", "255 km", "4,210 km"];
const tripsCard = (page: Page) =>
  page.getByRole("region", { name: /^(Accepted trips|Принятые рейсы)$/ });
const qualification = (page: Page, game: "ETS2" | "ATS") =>
  page.getByRole("region", { name: new RegExp(`^${game}( ·|$)`) });
const chartCard = (page: Page) =>
  page.getByRole("region", { name: /^(Distance by month|Пробег по месяцам)$/ });
const chartHeading = (page: Page) =>
  chartCard(page).getByRole("heading", {
    level: 2,
    name: /^(Distance by month|Пробег по месяцам)$/,
  });
/** The last month of the analytics window, from the chart's table view. */
async function lastMonth(page: Page) {
  const table = chartCard(page).getByRole("button", { name: "Table", exact: true });
  if ((await table.getAttribute("aria-pressed")) !== "true") await table.click();
  return chartCard(page).getByRole("rowheader").last();
}
const gameGroup = (page: Page) => page.getByRole("group", { name: /^(Game|Игра)$/ });
async function loaded(page: Page) {
  await expect(tripsCard(page).getByRole("table")).toBeVisible();
  await expect(kpis(page).getByRole("term").first()).toBeVisible();
}
async function box(locator: Locator) {
  const value = await locator.boundingBox();
  if (!value) throw new Error("ELEMENT_NOT_RENDERED");
  return value;
}
async function capture(page: Page, info: TestInfo, name: string) {
  await page.evaluate(() => document.fonts.ready);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath(`${name}.png`), fullPage: true });
}
/** The table stays inside its card: no column spills into the neighbouring column. */
const tableFits = (card: Locator) =>
  card.evaluate((element) => {
    const table = element.querySelector("table");
    if (!table) return false;
    const style = getComputedStyle(element);
    const right = element.getBoundingClientRect().right - Number.parseFloat(style.paddingRight);
    return table.getBoundingClientRect().right <= right + 0.5;
  });
const noOverflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
/** Recharts keeps its pixel width until its ResizeObserver runs in the next rendering step. */
const chartResized = (page: Page) =>
  expect
    .poll(() =>
      chartCard(page)
        .locator(".recharts-wrapper")
        .evaluate((chart) => {
          const area = chart.closest(".chart")?.getBoundingClientRect().right ?? 0;
          return chart.getBoundingClientRect().right <= area + 0.5;
        }),
    )
    .toBe(true);
/** Lines whose text breaks inside a word: a line starts right after a letter of the same word. */
function midWordBreaks(root: Locator, selector: string) {
  return root.evaluate((element, css) => {
    const broken: string[] = [];
    for (const target of Array.from(element.querySelectorAll(css))) {
      const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent ?? "";
        let previousTop: number | null = null;
        for (let index = 0; index < text.length; index += 1) {
          const range = document.createRange();
          range.setStart(node, index);
          range.setEnd(node, index + 1);
          const rect = range.getClientRects()[0];
          if (!rect) continue;
          if (
            previousTop !== null &&
            rect.top > previousTop + 2 &&
            /[\p{L}\p{N}]/u.test(text[index - 1] ?? "") &&
            /[\p{L}\p{N}]/u.test(text[index] ?? "")
          )
            broken.push(text);
          previousTop = rect.top;
        }
      }
    }
    return broken;
  }, selector);
}

test.describe("Compact driver profile", () => {
  test(
    "shows identity, statistics, qualification and accepted trips without IDs or faked metrics",
    browserCase(["@functional"]),
    async ({ page }, info) => {
      const state = await mockDriverRoutes(page);
      await open(page, alphaId);
      await loaded(page);

      const header = page.getByRole("main").locator("header.driver-header");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("AlphaHauler");
      for (const text of [
        "Driver",
        "Dispatcher",
        "Active",
        "ETS2 · Driver II",
        "ATS · Highway Driver III",
        "In the company since 12 Mar 2026 · last trip yesterday",
      ])
        await expect(header.getByText(text, { exact: true })).toBeVisible();
      const lastTrip = header.locator("time");
      await expect(lastTrip).toHaveAttribute("datetime", "2026-11-14T16:20:00.000Z");
      await lastTrip.hover();
      await expect(page.getByRole("tooltip")).toHaveText("14 Nov 2026, 16:20");
      await page.mouse.move(0, 0);
      await expect(header.getByText("You", { exact: true })).toHaveCount(0);
      // Access links need members.manage.
      await expect(header.getByRole("link", { name: "Access and roles" })).toHaveCount(0);

      // KPIs: lifetime totals, the rounded average trip and the directory's 30-day distance.
      const strip = kpis(page);
      await expect(strip).toHaveAccessibleName("Driver statistics");
      await expect(strip.getByText("both games", { exact: true })).toBeVisible();
      await expect(strip.getByRole("term")).toHaveText([
        "Total",
        "Trips",
        "Average trip",
        /^Last 30 days/,
      ]);
      await expect(kpiValues(page)).toHaveText(alphaKpis);
      const hint = strip.getByRole("button", { name: "How the 30 days are counted" });
      await hint.click();
      await expect(page.getByRole("dialog")).toHaveText(
        "The 30-day distance counts accepted trips whose reporting time falls in the 30 days up to 14 Nov 2026, 12:00 (UTC), as in the drivers list. Pending and rejected reports are not counted.",
      );
      await page.keyboard.press("Escape");
      await expect(hint).toBeFocused();

      // Qualification cards with public progress toward the current level's conditions and the ladder.
      const ets2 = qualification(page, "ETS2");
      await expect(ets2.getByRole("heading", { level: 2 })).toHaveText("ETS2 · Driver II");
      await expect(ets2.getByText("Next: Driver I")).toBeVisible();
      const ladder = ets2.getByRole("list", { name: "Level ladder" });
      await expect(ladder.locator(".driver-ladder-arrow")).toHaveCount(3);
      for (const arrow of await ladder.locator(".driver-ladder-arrow").all())
        await expect(arrow).toHaveAttribute("aria-hidden", "true");
      expect(await ladder.evaluate((element) => getComputedStyle(element).cursor)).toBe("default");
      await expect(ladder.locator(".driver-ladder-name")).toHaveText([
        "Trainee",
        "Driver III",
        "Driver II",
        "Driver I",
      ]);
      await expect(ets2.locator('[aria-current="step"] .driver-ladder-name')).toHaveText(
        "Driver II",
      );
      await expect(ets2.getByRole("definition")).toHaveText(["41 / 50", "52,300 / 60,000 km"]);
      await expect(ets2.getByText("On the level since 20 Aug 2026, 09:00 (UTC)")).toBeVisible();
      const ats = qualification(page, "ATS");
      await expect(ats.getByRole("heading", { level: 2 })).toHaveText("ATS · Highway Driver III");
      await expect(ats.getByText("Next: Highway Driver II")).toBeVisible();
      // ATS progress and conditions read in miles (61,200 / 100,000 km).
      await expect(ats.getByRole("definition")).toHaveText([
        "50 / 80",
        "38,027.917 / 62,137.119 mi",
      ]);
      // Promotion is automatic, so there is no eligibility or confirmation state to show.
      await expect(page.getByText(/Requirements met|awaiting confirmation/)).toHaveCount(0);
      await expect(
        page.getByText(/^Progress counts credited trips and actual distance on the current level/),
      ).toBeVisible();

      // The accepted history is scoped to this member and retains exact all-game totals.
      const trips = tripsCard(page);
      await expect(trips.getByText("Times: UTC")).toBeVisible();
      await expect(trips.getByRole("columnheader")).toHaveText([
        "Completed / confirmed",
        "Route",
        "Cargo",
        "Source",
        "Distance",
      ]);
      await expect(trips.getByRole("row")).toHaveCount(6);
      await expect(trips.getByRole("link", { name: "Осло → Гётеборг" })).toHaveAttribute(
        "href",
        "/account/trips/55000000-0000-4000-8000-000000000001",
      );
      await expect(
        trips.getByRole("link", { name: "Grand Junction · English name → Шайенн" }),
      ).toBeVisible();
      await expect(trips.getByText("Бумага")).toHaveCount(0);
      await expect(trips.getByText("Telemetry + Manual report")).toBeVisible();
      await expect(trips.getByRole("cell", { name: "Unavailable" })).toHaveCount(1);
      await expect(trips.getByRole("cell", { name: "Unknown" })).toHaveCount(2);
      await expect(trips.getByText(/Lifetime|64,585/)).toHaveCount(0);
      await expect(trips.getByText("Staff confirmation")).toBeVisible();
      await expect(trips.getByText("Reporting time", { exact: true })).toBeVisible();
      await expect(trips.getByRole("link", { name: "All trips by AlphaHauler" })).toHaveAttribute(
        "href",
        `/account/trips?scope=company&ownerId=${alphaId}`,
      );
      await expect(trips.getByText(/^Pending and rejected reports/)).toBeVisible();

      // Chart: peak summary; the table view shows exact values with the reporting timezone.
      await expect(chartCard(page).getByText("Reporting timezone: Europe/Moscow")).toBeVisible();
      await expect(chartCard(page).getByText("Highest: October 2026, 4,000 km")).toBeVisible();

      const text = (await main(page).innerText()).toLowerCase();
      expect(text).not.toContain(levelId("ets2", "driver_ii"));
      for (const absent of ["convoys", "steam", "truckersmp"]) expect(text).not.toContain(absent);
      expect(await page.content()).not.toContain("@example.invalid");
      expect(
        await page.evaluate(() => JSON.stringify([localStorage, sessionStorage])),
      ).not.toContain("@example.invalid");
      expect(state.unexpected).toEqual([]);
      await capture(page, info, "driver-profile-en");
    },
  );

  test(
    "shows the membership line and the four KPIs for each Stage 4 profile shape",
    browserCase(["@functional"]),
    async ({ page }) => {
      const state = await mockDriverRoutes(page, {
        capabilities: [...memberCapabilities, "members.manage"],
      });
      const header = page.locator("header.driver-header");
      await open(page, alphaId);
      await loaded(page);
      const access = header.getByRole("link", { name: "Access and roles" });
      // Access opens the panel over the drivers directory, on the Left tab for a former member.
      await expect(access).toHaveAttribute("href", `/account/drivers?access=${alphaId}`);
      await open(page, formerId);
      await expect(header.getByRole("link", { name: "Access and roles" })).toHaveAttribute(
        "href",
        `/account/drivers?access=${formerId}&tab=former`,
      );

      // No accepted trip: zero totals and no average, never "Unavailable".
      state.profileTrips = "none";
      await open(page, betaId);
      await expect(
        header.getByText("In the company since 5 Oct 2026 · no accepted trips yet", {
          exact: true,
        }),
      ).toBeVisible();
      await expect(kpiValues(page)).toHaveText(["0 km", "0", "—No accepted trips", "0 km"]);
      await expect(kpis(page).locator('[data-kpi="average"] [aria-hidden="true"]')).toHaveText("—");

      // Without Trips the totals and the last trip are absent: unavailable, never 0.
      state.profileTrips = "off";
      await open(page, alphaId);
      await expect(
        header.getByText("In the company since 12 Mar 2026", { exact: true }),
      ).toBeVisible();
      await expect(header.getByText(/last trip|no accepted trips/)).toHaveCount(0);
      await expect(kpiValues(page)).toHaveText(Array(4).fill("Unavailable"));
      await expect(
        kpis(page).getByRole("button", { name: "How the 30 days are counted" }),
      ).toHaveCount(0);
      expect(state.requests.some((url) => url.pathname.startsWith("/api/v1/admin"))).toBe(false);
      expect(state.unexpected).toEqual([]);
    },
  );

  test(
    "the All drivers link opens the directory on the live Stage 4 list",
    browserCase(["@functional"]),
    async ({ page }) => {
      const state = await mockDriverRoutes(page);
      await open(page, alphaId);
      await loaded(page);
      await page.getByRole("link", { name: "All drivers", exact: true }).click();
      await expect(page).toHaveURL("/account/drivers");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Drivers");
      await expect(page.getByRole("link", { name: "AlphaHauler" })).toBeVisible();
      expect(
        state.requests.filter((url) => url.pathname === "/api/v1/members").map((url) => url.search),
      ).toEqual(["?limit=25&status=active&sort=distance30d&order=desc"]);
      expect(state.unexpected).toEqual([]);
    },
  );

  test(
    "requests exactly the profile, rolling analytics, assigned progress/levels and the owner trip page",
    browserCase(["@functional"]),
    async ({ page }) => {
      const state = await mockDriverRoutes(page);
      await open(page, alphaId);
      await loaded(page);
      await expect(qualification(page, "ATS").getByRole("definition").first()).toBeVisible();
      expect(profileRequests(state).sort()).toEqual(
        [
          `/api/v1/members/${alphaId}`,
          `/api/v1/members/${alphaId}/analytics?fromDate=2025-12-01&toDateExclusive=2026-12-01&granularity=month`,
          `/api/v1/members/${alphaId}/qualifications`,
          "/api/v1/qualification-levels?game=ets2",
          "/api/v1/qualification-levels?game=ats",
          `/api/v1/trips?scope=company&ownerId=${alphaId}&limit=10&order=completion_desc&locale=en`,
        ].sort(),
      );
      expect(state.requests.some((url) => url.pathname.startsWith("/api/v1/admin"))).toBe(false);
      expect(state.requests.some((url) => url.searchParams.get("scope") === "review")).toBe(false);
    },
  );

  test(
    "filters by game from the keyboard and refetches only analytics and trips",
    browserCase(["@functional", "@smoke-drivers"]),
    async ({ page }) => {
      const state = await mockDriverRoutes(page);
      await open(page, alphaId);
      await loaded(page);
      await expect(qualification(page, "ATS").getByRole("definition").first()).toBeVisible();
      const before = profileRequests(state).length;

      const ats = gameGroup(page).getByRole("button", { name: "ATS", exact: true });
      await ats.focus();
      await page.keyboard.press("Enter");
      await expect(ats).toHaveAttribute("aria-pressed", "true");
      await expect(gameGroup(page).getByRole("button", { name: "All games" })).toHaveAttribute(
        "aria-pressed",
        "false",
      );
      await expect(tripsCard(page).getByRole("row")).toHaveCount(3);
      // The chart follows the game filter: the ATS-only October peak, not the all-games one.
      await expect(chartCard(page).getByText("Highest: October 2026, 546.807 mi")).toBeVisible();
      await expect(kpiValues(page)).toHaveText(alphaKpis);
      expect(profileRequests(state).slice(before).sort()).toEqual(
        [
          `/api/v1/members/${alphaId}/analytics?fromDate=2025-12-01&toDateExclusive=2026-12-01&granularity=month&game=ats`,
          `/api/v1/trips?scope=company&ownerId=${alphaId}&game=ats&limit=10&order=completion_desc&locale=en`,
        ].sort(),
      );
      await expect(qualification(page, "ETS2")).toHaveCount(0);
      await expect(qualification(page, "ATS")).toBeVisible();
      const header = page.locator("header.driver-header");
      await expect(header.getByText("ETS2 · Driver II", { exact: true })).toBeVisible();
      await expect(header.getByText("ATS · Highway Driver III", { exact: true })).toBeVisible();
      await expect(ats).toBeFocused();
      // The KPIs cover both games and do not follow the game filter.
      await expect(kpiValues(page)).toHaveText(alphaKpis);
      await tripsCard(page).getByRole("link", { name: "All trips by AlphaHauler" }).click();
      await expect(page).toHaveURL(`/account/trips?scope=company&ownerId=${alphaId}&game=ats`);
      await expect(page.getByRole("table", { name: "Trip list" }).getByRole("row")).toHaveCount(3);
      await expect(page.getByText("Found 2", { exact: true })).toBeVisible();
      await expect
        .poll(() => state.requests.filter((url) => url.pathname === "/api/v1/trips").length)
        .toBe(3);
      const filtered = state.requests.filter((url) => url.pathname === "/api/v1/trips").at(-1);
      expect(filtered?.searchParams.get("ownerId")).toBe(alphaId);
      expect(filtered?.searchParams.has("decision")).toBe(false);
    },
  );

  test(
    "shows the server's ten recent trips without scanning other owners",
    browserCase(["@functional"]),
    async ({ page }) => {
      const state = await mockDriverRoutes(page, { bulkTrips: true, tripsNextCursor: false });
      await open(page, alphaId);
      await loaded(page);
      await expect(tripsCard(page).getByRole("row")).toHaveCount(11);
      await expect(tripsCard(page).getByText(/among the latest/)).toHaveCount(0);
      expect(profileRequests(state).filter((path) => path.startsWith("/api/v1/trips?"))).toEqual([
        `/api/v1/trips?scope=company&ownerId=${alphaId}&limit=10&order=completion_desc&locale=en`,
      ]);
      await switchLanguage(page, "ru");
      await expect(
        tripsCard(page).getByRole("link", { name: "Все рейсы AlphaHauler" }),
      ).toBeVisible();
      await expect(tripsCard(page).getByRole("row")).toHaveCount(11);
    },
  );

  test(
    "own profile uses the exact own trip page and links to all own trips",
    browserCase(["@functional"]),
    async ({ page }) => {
      const state = await mockDriverRoutes(page);
      await open(page, selfId);
      await loaded(page);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Fictional Yukon Member");
      await expect(
        page.locator("header.driver-header").getByText("You", { exact: true }),
      ).toBeVisible();
      expect(profileRequests(state)).toContain(
        "/api/v1/trips?scope=mine&decision=accepted&limit=10&order=completion_desc&locale=en",
      );
      expect(profileRequests(state).some((path) => path.includes("scope=company"))).toBe(false);
      await expect(tripsCard(page).getByRole("row")).toHaveCount(3);
      await expect(tripsCard(page).getByText(/among the latest/)).toHaveCount(0);
      await expect(tripsCard(page).getByRole("link", { name: "All my trips" })).toHaveAttribute(
        "href",
        "/account/trips?scope=mine&decision=accepted",
      );
      await expect(qualification(page, "ATS").getByText("No qualification assigned")).toBeVisible();

      state.emptyTrips = true;
      state.tripsNextCursor = false;
      await gameGroup(page).getByRole("button", { name: "ETS2", exact: true }).click();
      await expect(tripsCard(page).getByText("You have no accepted trips yet.")).toBeVisible();
      await expect(tripsCard(page).getByRole("link", { name: "All my trips" })).toHaveAttribute(
        "href",
        "/account/trips?scope=mine&decision=accepted&game=ets2",
      );
    },
  );

  test(
    "former member without assignments shows the badge and requests no progress or levels",
    browserCase(["@functional"]),
    async ({ page }) => {
      const state = await mockDriverRoutes(page);
      await open(page, formerId);
      await expect(kpis(page).getByRole("term").first()).toBeVisible();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("GammaRetired");
      await expect(
        page.locator("header.driver-header").getByText("Former member", { exact: true }),
      ).toBeVisible();
      await expect(
        page
          .locator("header.driver-header")
          .getByText("Joined the company on 1 Jun 2025 · last trip 10 Feb 2026", { exact: true }),
      ).toBeVisible();
      for (const game of ["ETS2", "ATS"] as const)
        await expect(
          qualification(page, game).getByText("No qualification assigned"),
        ).toBeVisible();
      await expect(page.locator("header.driver-header .driver-level-chip")).toHaveCount(0);
      await expect(kpiValues(page)).toHaveText(["21,400 km", "87", "246 km", "0 km"]);
      // The member's analytics reach the chart.
      await expect(chartCard(page).getByText("Highest: October 2026, 4,000 km")).toBeVisible();
      await expect(tripsCard(page).getByText("No accepted trips yet.")).toBeVisible();
      const paths = profileRequests(state);
      expect(paths.filter((path) => path.includes("qualification"))).toEqual([]);
      expect(paths).toHaveLength(3);
    },
  );

  test(
    "covers loading, not found, retryable error, forbidden and missing company.read",
    browserCase(["@functional"]),
    async ({ page }) => {
      const state = await mockDriverRoutes(page, { holdProfile: true });
      await open(page, alphaId);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Driver profile");
      await expect(page.getByRole("status").filter({ hasText: "Loading data..." })).toHaveCount(1);
      state.releaseProfile();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("AlphaHauler");

      await open(page, unknownId);
      await expect(page.getByText("Driver not found")).toBeVisible();
      await expect(page.getByRole("link", { name: "Back to drivers directory" })).toHaveAttribute(
        "href",
        "/account/drivers",
      );

      state.failures.profile = 503;
      await open(page, alphaId);
      const alert = page.getByRole("alert").filter({ hasText: "Failed to load data" });
      await expect(alert).toBeVisible();
      delete state.failures.profile;
      await alert.getByRole("button", { name: "Retry" }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("AlphaHauler");
      await expect(page.getByRole("heading", { level: 1 })).toBeFocused();

      state.failures.profile = 403;
      await open(page, betaId);
      await expect(page.getByText("You do not have access to driver profiles.")).toBeVisible();
      delete state.failures.profile;

      state.capabilities = memberCapabilities.filter((item) => item !== "company.read");
      const before = state.requests.length;
      await open(page, alphaId);
      await expect(page.getByText("You do not have access to driver profiles.")).toBeVisible();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Driver profile");
      expect(
        state.requests.slice(before).filter((url) => url.pathname.startsWith("/api/v1/members")),
      ).toEqual([]);
    },
  );

  test(
    "keeps available blocks when analytics, progress, levels or trips fail",
    browserCase(["@functional"]),
    async ({ page }) => {
      const state = await mockDriverRoutes(page, { failures: { analytics: 503 } });
      await open(page, alphaId);
      // The KPIs come from the profile, so only the chart reports an analytics failure.
      await expect(chartCard(page).getByText("Could not load statistics.")).toBeVisible();
      await expect(kpiValues(page)).toHaveText(alphaKpis);
      await expect(kpis(page).getByRole("alert")).toHaveCount(0);
      await expect(tripsCard(page).getByRole("table")).toBeVisible();
      delete state.failures.analytics;
      await chartCard(page).getByRole("button", { name: "Retry" }).click();
      await expect(chartCard(page).getByText("Highest: October 2026, 4,000 km")).toBeVisible();
      await expect(chartHeading(page)).toBeFocused();

      state.failures.analytics = 409;
      await open(page, alphaId);
      await expect(
        chartCard(page).getByText(/until the company reporting timezone is configured/),
      ).toBeVisible();
      await expect(chartCard(page).getByRole("button", { name: "Retry" })).toHaveCount(0);
      await expect(kpiValues(page)).toHaveText(alphaKpis);
      delete state.failures.analytics;

      state.emptyAnalytics = true;
      await open(page, alphaId);
      await expect(kpiValues(page)).toHaveText(alphaKpis);
      await expect(
        chartCard(page).getByText("No accepted trips in the last 12 months."),
      ).toBeVisible();
      state.emptyAnalytics = false;

      state.failures.qualifications = 503;
      await open(page, alphaId);
      await expect(qualification(page, "ATS").getByText("Progress unavailable")).toBeVisible();
      await expect(qualification(page, "ETS2").getByText("Progress unavailable")).toBeVisible();
      delete state.failures.qualifications;

      state.failures.levels = 503;
      await open(page, alphaId);
      await expect(
        page.locator("header.driver-header").getByText("ETS2 · Level unavailable", { exact: true }),
      ).toBeVisible();
      await expect(qualification(page, "ETS2").getByRole("heading", { level: 2 })).toHaveText(
        "ETS2 · Level unavailable",
      );
      await expect(qualification(page, "ETS2").getByRole("definition").first()).toHaveText(
        "41 / 50",
      );
      await expect(qualification(page, "ETS2").getByRole("list")).toHaveCount(0);
      delete state.failures.levels;

      state.failures.trips = 503;
      await open(page, alphaId);
      await expect(tripsCard(page).getByText("Could not load trips.")).toBeVisible();
      delete state.failures.trips;
      await tripsCard(page).getByRole("button", { name: "Retry" }).click();
      await expect(tripsCard(page).getByRole("table")).toBeVisible();
      await expect(tripsCard(page).getByRole("heading", { name: "Accepted trips" })).toBeFocused();

      state.emptyTrips = true;
      state.tripsNextCursor = false;
      await open(page, alphaId);
      await expect(tripsCard(page).getByText("No accepted trips yet.")).toBeVisible();
    },
  );

  test(
    "distinguishes terminal, configured nullable minima and unconfigured promotion thresholds",
    browserCase(["@functional"]),
    async ({ page }) => {
      await mockDriverRoutes(page);
      await open(page, topId);
      await loaded(page);
      const ets2 = qualification(page, "ETS2");
      await expect(ets2.getByRole("heading", { level: 2 })).toHaveText("ETS2 · Driver I");
      await expect(ets2.getByText("Top level")).toBeVisible();
      await expect(ets2.getByRole("definition")).toHaveText(["12", "9,800 km"]);
      const warning = ets2.getByText("No promotion conditions are set.");
      await expect(warning).toHaveCount(0);
      await expect(ets2.locator(".driver-bar")).toHaveCount(0);

      let configured = true;
      await page.route(`**/api/v1/members/${alphaId}/qualifications`, (route) => {
        const fixture = qualificationsFixture(alphaId);
        const item = fixture.data.items.find((entry) => entry.game === "ets2");
        if (!item) throw new Error("SYNTHETIC_QUALIFICATION_MISSING");
        item.conditions = {
          requiredTrips: null,
          requiredDistanceM: configured ? "100000000" : null,
        };
        return route.fulfill({ json: fixture });
      });
      await open(page, alphaId);
      await expect(ets2.getByRole("definition")).toHaveText(["41", "52,300 / 100,000 km"]);
      await expect(ets2.locator(".driver-bar")).toHaveCount(1);
      await expect(warning).toHaveCount(0);

      configured = false;
      await page.reload();
      await expect(ets2.getByRole("definition")).toHaveText(["41", "52,300 km"]);
      await expect(warning).toBeVisible();
    },
  );

  test(
    "fits every viewport with phone cards and compact or touch targets",
    browserCase(["@layout"]),
    async ({ page }, info) => {
      await mockDriverRoutes(page);
      for (const locale of ["en", "ru"] as const) {
        await open(page, alphaId);
        if (locale === "ru") await switchLanguage(page, "ru");
        await expect(tripsCard(page).getByRole("table")).toBeVisible();
        expect(await noOverflow(page)).toBe(true);
        const width = page.viewportSize()?.width ?? 0;
        const label = tripsCard(page).locator(".driver-cell-label").first();
        if (width <= 760) {
          await expect(label).toBeVisible();
          const group = await box(gameGroup(page));
          const title = await box(page.getByRole("heading", { level: 1 }));
          expect(group.y).toBeGreaterThan(title.y + title.height - 1);
        } else await expect(label).toBeHidden();
        await capture(page, info, `driver-profile-${locale}`);
      }
      const coarse = await page.evaluate(() => matchMedia("(pointer: coarse)").matches);
      if (info.project.name === "mobile-chromium") expect(coarse).toBe(true);
      const expectTarget = async (target: Locator, fine: number) => {
        const { height } = await box(target);
        if (coarse) expect(height).toBeGreaterThanOrEqual(40);
        else expect(height).toBeGreaterThanOrEqual(fine - 0.5);
      };
      for (const segment of await gameGroup(page).getByRole("button").all())
        await expectTarget(segment, 24);
      await expectTarget(page.locator("a.driver-back"), 30);
      for (const link of await tripsCard(page).locator("a.driver-trip-link").all())
        await expectTarget(link, 30);
    },
  );

  test(
    "uses two columns from 1200px and wraps Russian only between words",
    browserCase(["@layout", "@viewport-desktop"]),
    async ({ page }, info) => {
      await mockDriverRoutes(page);
      for (const width of [1280, 1200]) {
        await page.setViewportSize({ width, height: 800 });
        await open(page, alphaId);
        await switchLanguage(page, "ru");
        await expect(tripsCard(page).getByRole("table")).toBeVisible();
        await expect(qualification(page, "ATS").getByRole("definition").first()).toBeVisible();
        // font-display: swap lays the page out in a fallback font until Huninn arrives.
        await page.evaluate(() => document.fonts.ready);
        const trips = await box(tripsCard(page));
        const side = await box(qualification(page, "ETS2"));
        expect(side.x).toBeGreaterThan(trips.x + trips.width - 1);
        expect(Math.abs(side.y - trips.y)).toBeLessThan(2);
        expect(await noOverflow(page)).toBe(true);
        expect(
          await midWordBreaks(
            main(page),
            ".driver-trips-table td, .driver-kpi dt, .driver-kpi dd, .driver-qualification, .badge, .driver-level-chip",
          ),
        ).toEqual([]);
        expect(await tableFits(tripsCard(page))).toBe(true);
        expect(
          await tripsCard(page)
            .locator("td")
            .evaluateAll(
              (cells) => cells.filter((cell) => cell.scrollWidth > cell.clientWidth).length,
            ),
        ).toBe(0);
        if (width === 1200) await capture(page, info, "driver-profile-ru-1200");
      }
      await page.setViewportSize({ width: 1199, height: 800 });
      const trips = await box(tripsCard(page));
      const side = await box(qualification(page, "ETS2"));
      expect(side.y).toBeGreaterThan(trips.y + trips.height - 1);
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(tripsCard(page).locator(".driver-cell-label").first()).toBeVisible();
      await chartResized(page);
      expect(await noOverflow(page)).toBe(true);
      expect(await midWordBreaks(main(page), ".driver-trips-table td, .driver-kpi dt")).toEqual([]);
      expect(
        await tripsCard(page)
          .locator("td > span")
          .evaluateAll(
            (cells) =>
              cells.filter((cell) => cell.scrollWidth > (cell.parentElement?.clientWidth ?? 0))
                .length,
          ),
      ).toBe(0);
    },
  );

  test(
    "exposes headings, regions, table semantics and a logical keyboard order",
    browserCase(["@layout", "@viewport-non-mobile"]),
    async ({ page }) => {
      await mockDriverRoutes(page);
      await open(page, selfId);
      await loaded(page);
      await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
      for (const region of [
        kpis(page),
        tripsCard(page),
        qualification(page, "ETS2"),
        chartCard(page),
      ])
        await expect(region).toBeVisible();
      await expect(tripsCard(page).getByRole("table")).toHaveAccessibleName(
        "Accepted trips of Fictional Yukon Member",
      );
      await expect(
        qualification(page, "ETS2").locator('[aria-current="step"] .driver-ladder-name'),
      ).toHaveText("Trainee");
      await expect(qualification(page, "ETS2").locator(".driver-bar").first()).toHaveAttribute(
        "aria-hidden",
        "true",
      );

      const back = page.getByRole("link", { name: "All drivers", exact: true });
      await back.focus();
      const order: string[] = [];
      for (let step = 0; step < 12; step += 1) {
        order.push(
          await page.evaluate(() => {
            const active = document.activeElement as HTMLElement | null;
            return (
              active?.getAttribute("aria-label") ??
              active?.textContent?.replace(/\s+/g, " ").trim() ??
              ""
            );
          }),
        );
        await page.keyboard.press("Tab");
      }
      expect(order).toEqual([
        "All drivers",
        // The relative last trip shows its absolute date on focus.
        "2 days ago",
        "All games",
        "ETS2",
        "ATS",
        // How the 30 days are counted.
        "How the 30 days are counted",
        "Гамбург → Берлин",
        "Прага → Вена",
        "All my trips",
        // The current level name links to its level page.
        "Trainee",
        "Chart",
        "Table",
      ]);
      const table = chartCard(page).getByRole("button", { name: "Table" });
      await table.focus();
      await page.keyboard.press("Enter");
      await expect(table).toBeFocused();
      await expect(table).toHaveAttribute("aria-pressed", "true");
      await expect(chartCard(page).getByRole("table")).toHaveAccessibleName(
        "Distance by month (Europe/Moscow)",
      );
      await expect(chartCard(page).getByRole("rowheader").last()).toHaveText("November 2026");
    },
  );

  test(
    "switches between Russian and English and keeps the selected game",
    browserCase(["@functional"]),
    async ({ page }) => {
      await mockDriverRoutes(page);
      await open(page, alphaId);
      await loaded(page);
      await gameGroup(page).getByRole("button", { name: "ATS", exact: true }).click();
      await switchLanguage(page, "ru");
      await expect(
        gameGroup(page).getByRole("button", { name: "ATS", exact: true }),
      ).toHaveAttribute("aria-pressed", "true");
      await expect(kpis(page)).toHaveAccessibleName("Показатели водителя");
      await expect(kpis(page).getByRole("term")).toHaveText([
        "Всего",
        "Рейсов",
        "Средний рейс",
        /^За 30 дней/,
      ]);
      await expect(kpis(page).getByText("обе игры", { exact: true })).toBeVisible();
      await expect(kpiValues(page)).toHaveText(["64 585,25 км", "253", "255 км", "4 210 км"]);
      await expect(page.locator("header.driver-header time")).toHaveText("вчера");
      await expect(tripsCard(page).getByRole("columnheader")).toHaveText([
        "Завершён / подтверждён",
        "Маршрут",
        "Груз",
        "Источник",
        "Пробег",
      ]);
      await expect(
        qualification(page, "ATS").getByText("Следующий: Highway Driver II"),
      ).toBeVisible();
      await expect(
        chartCard(page).getByText("Часовой пояс отчётности: Europe/Moscow"),
      ).toBeVisible();
      const text = await main(page).innerText();
      expect(text).not.toMatch(/\b(profile|kpi|trips|qualification|chart|states)\.[a-z]/);
      await switchLanguage(page, "en");
      await expect(
        gameGroup(page).getByRole("button", { name: "ATS", exact: true }),
      ).toHaveAttribute("aria-pressed", "true");
      await expect(kpis(page)).toHaveAccessibleName("Driver statistics");
    },
  );
});

test.describe("Driver profile reporting-timezone window", () => {
  const statsPath = "/api/v1/public/company-stats";
  const analyticsPath = `/api/v1/members/${alphaId}/analytics`;
  const windowOf = (fromDate: string, toDateExclusive: string, game?: "ets2" | "ats") =>
    `${analyticsPath}?fromDate=${fromDate}&toDateExclusive=${toDateExclusive}&granularity=month${game ? `&game=${game}` : ""}`;
  // 31 Oct 2026, 22:30 UTC is already 1 Nov 01:30 in Moscow.
  const monthEnd = "2026-10-31T22:30:00Z";
  const novemberWindow = windowOf("2025-12-01", "2026-12-01");
  const utcOctoberWindow = windowOf("2025-11-01", "2026-11-01");
  type State = Awaited<ReturnType<typeof mockDriverRoutes>>;
  const statsRequests = (state: State) =>
    state.requests.filter((url) => url.pathname === statsPath);
  const analyticsRequests = (state: State) =>
    state.requests
      .filter((url) => url.pathname === analyticsPath)
      .map((url) => `${url.pathname}${url.search}`);
  const loadingStatus = (page: Page) =>
    page.getByRole("status").filter({ hasText: "Loading data..." });

  for (const { zone, clock } of [
    { zone: "Europe/Moscow", clock: monthEnd },
    // 1 Dec 2026, 07:30 UTC is still 30 Nov 23:30 in Los Angeles.
    { zone: "America/Los_Angeles", clock: "2026-12-01T07:30:00Z" },
  ])
    test(
      `the first analytics request uses the ${zone} calendar month`,
      browserCase(["@functional"]),
      async ({ page }) => {
        const state = await mockDriverRoutes(page, { reportingTimezone: zone });
        await open(page, alphaId, clock);
        await loaded(page);
        await expect(await lastMonth(page)).toHaveText("November 2026");
        expect(statsRequests(state)).toHaveLength(1);
        const firstStats = state.requests.findIndex((url) => url.pathname === statsPath);
        const firstAnalytics = state.requests.findIndex((url) => url.pathname === analyticsPath);
        expect(firstStats).toBeGreaterThanOrEqual(0);
        expect(firstStats).toBeLessThan(firstAnalytics);
        expect(analyticsRequests(state)).toEqual([novemberWindow]);
        expect(state.unexpected).toEqual([]);

        const november = chartCard(page).getByRole("row").last().getByRole("cell");
        await expect(november).toHaveText(["1,482 km", "5"]);
        await gameGroup(page).getByRole("button", { name: "ATS", exact: true }).click();
        await expect.poll(() => analyticsRequests(state).length).toBe(2);
        await expect(await lastMonth(page)).toHaveText("November 2026");
        // The table shows the ATS-only month, not the cached all-games one.
        await expect(november).toHaveText(["181.44 mi", "1"]);
        expect(analyticsRequests(state)).toEqual([
          novemberWindow,
          windowOf("2025-12-01", "2026-12-01", "ats"),
        ]);
        expect(statsRequests(state)).toHaveLength(1);
      },
    );

  test(
    "only analytics waits for the reporting timezone",
    browserCase(["@functional"]),
    async ({ page }) => {
      const state = await mockDriverRoutes(page);
      state.hold("stats");
      await open(page, alphaId, monthEnd);
      await expect.poll(() => statsRequests(state).length).toBe(1);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("AlphaHauler");
      await expect(tripsCard(page).getByRole("table")).toBeVisible();
      await expect(chartCard(page)).toHaveAttribute("aria-busy", "true");
      await expect(kpiValues(page)).toHaveText(alphaKpis);
      await expect(loadingStatus(page)).toHaveCount(1);
      expect(analyticsRequests(state)).toEqual([]);

      state.release("stats");
      await expect(await lastMonth(page)).toHaveText("November 2026");
      await expect(chartCard(page)).toHaveAttribute("aria-busy", "false");
      expect(analyticsRequests(state)).toEqual([novemberWindow]);
      expect(state.unexpected).toEqual([]);
    },
  );

  for (const variant of ["failed", "unavailable"] as const)
    test(
      `falls back to the UTC month when the reporting timezone is ${variant}`,
      browserCase(["@functional"]),
      async ({ page }) => {
        // The real API answers analytics with 409 without a reporting timezone; the mock answers
        // 200, so this case checks the request dates only.
        const state = await mockDriverRoutes(
          page,
          variant === "failed" ? { failures: { stats: 503 } } : { reportingTimezone: null },
        );
        await open(page, alphaId, monthEnd);
        await loaded(page);
        await expect(await lastMonth(page)).toHaveText("October 2026");
        await expect(page.getByRole("alert")).toHaveCount(0);
        expect(statsRequests(state)).toHaveLength(1);
        expect(analyticsRequests(state)).toEqual([utcOctoberWindow]);
        expect(state.unexpected).toEqual([]);
      },
    );

  test(
    "Retry rereads a failed timezone once and then loads the zone window",
    browserCase(["@functional"]),
    async ({ page }) => {
      const state = await mockDriverRoutes(page, { failures: { stats: 503, analytics: 503 } });
      await open(page, alphaId, monthEnd);
      await expect(chartCard(page).getByText("Could not load statistics.")).toBeVisible();
      expect(analyticsRequests(state)).toEqual([utcOctoberWindow]);

      delete state.failures.stats;
      delete state.failures.analytics;
      state.hold("stats");
      // Two presses in one task: the second reuses the stats read already in flight.
      await chartCard(page)
        .getByRole("button", { name: "Retry" })
        .evaluate((button: HTMLButtonElement) => {
          button.click();
          button.click();
        });
      await expect(chartHeading(page)).toBeFocused();
      await expect.poll(() => statsRequests(state).length).toBe(2);
      await expect(chartCard(page)).toHaveAttribute("aria-busy", "true");
      await expect(chartCard(page).getByText("Could not load statistics.")).toHaveCount(0);
      expect(analyticsRequests(state)).toEqual([utcOctoberWindow]);

      state.release("stats");
      await expect(chartCard(page).getByText("Highest: October 2026, 4,000 km")).toBeVisible();
      await expect(chartHeading(page)).toBeFocused();
      await expect(await lastMonth(page)).toHaveText("November 2026");
      expect(statsRequests(state)).toHaveLength(2);
      expect(analyticsRequests(state)).toEqual([utcOctoberWindow, novemberWindow]);
    },
  );

  test(
    "hides cached fallback statistics while a failed timezone is reread on return",
    browserCase(["@functional"]),
    async ({ page }) => {
      const state = await mockDriverRoutes(page, { failures: { stats: 503 } });
      await open(page, alphaId, monthEnd);
      await loaded(page);
      await expect(await lastMonth(page)).toHaveText("October 2026");

      // Leave and return in the same document, so the failed stats and UTC analytics stay cached.
      await page.evaluate(() => {
        history.pushState(null, "", "/account/drivers");
        dispatchEvent(new PopStateEvent("popstate"));
      });
      await expect(kpis(page)).toHaveCount(0);
      delete state.failures.stats;
      state.hold("stats");
      const before = analyticsRequests(state).length;
      await page.goBack();
      await expect.poll(() => statsRequests(state).length).toBe(2);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("AlphaHauler");
      await expect(chartCard(page)).toHaveAttribute("aria-busy", "true");
      await expect(chartCard(page).getByText(/October 2026/)).toHaveCount(0);
      expect(analyticsRequests(state).slice(before)).toEqual([]);

      state.release("stats");
      await expect(await lastMonth(page)).toHaveText("November 2026");
      expect(analyticsRequests(state).slice(before)).toEqual([novemberWindow]);
    },
  );

  test(
    "requests no timezone without company.read",
    browserCase(["@functional"]),
    async ({ page }) => {
      const state = await mockDriverRoutes(page, {
        capabilities: memberCapabilities.filter((item) => item !== "company.read"),
      });
      await open(page, alphaId, monthEnd);
      await expect(page.getByText("You do not have access to driver profiles.")).toBeVisible();
      expect(statsRequests(state)).toEqual([]);
      expect(state.requests.some((url) => url.pathname.startsWith("/api/v1/members"))).toBe(false);
    },
  );
});

for (const locale of ["en", "ru"] as const)
  test(
    `the canonical city name reads as secondary text on the driver's trips (${locale})`,
    browserCase(["@layout"]),
    async ({ page }, info) => {
      await mockDriverRoutes(page);
      await page.route(
        (url) => url.pathname === "/api/v1/trips",
        (route) => {
          const fixture = tripsFixture(new URL(route.request().url()).searchParams);
          const first = fixture.data.items[0];
          if (first?.origin) first.origin = { ...first.origin, nameNative: "Krönburg" };
          if (first?.destination)
            first.destination = { ...first.destination, nameNative: first.destination.label };
          return route.fulfill({ json: fixture });
        },
      );
      await open(page, alphaId);
      if (locale === "ru") await switchLanguage(page, "ru");
      const route = tripsCard(page).locator("a.driver-trip-link").first();
      await expect(route).toContainText("· Krönburg");
      await expect(route.locator(".catalog-native")).toHaveCount(1);
      await expect(route.locator(".catalog-native")).toHaveCSS("display", "inline");
      expect(await noOverflow(page)).toBe(true);
      await capture(page, info, `driver-native-${locale}`);
    },
  );
