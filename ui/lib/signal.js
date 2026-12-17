// @ts-check
// Signal view models: pure, tested in node (test/ui-lib.test.ts "signal header"). Later stages add trend chips, KPI cards and Needs you here.

/** The header's date line in the browser's time zone, the zone named after it: "Thursday 17 December 2026 · Asia/Jerusalem". @param {Date} now @param {string} tz */
export function dateLine(now, tz) {
  const day = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: tz }).format(now);
  return `${day} · ${tz}`;
}
