// Daily check that production statistics still reach Matomo and the
// stats-recorder, with a Mattermost alert otherwise.

import axios from "axios"
import { callMatomo } from "./custom-stats/matomo.js"
import Mattermost from "../backend/lib/mattermost-bot/mattermost.js"

const STATS_RECORDER_URL =
  process.env.STATS_RECORDER_URL ||
  "https://mes-aides.1jeune1solution.beta.gouv.fr/stats-recorder"

// Usual daily volumes (late 2026): 7k-12k visits, 50k-150k Matomo events,
// ~60k stats-recorder records. Thresholds leave room for quiet days.
const MATOMO_MIN_VISITS = 1500
const MATOMO_MIN_EVENTS = 10000
const RECORDER_MIN_RECORDS_LAST_24H = 5000
const RECORDER_MAX_HOURS_SINCE_LAST_RECORD = 6

const MAX_DROP_RATIO = 0.5 // Drop compared to the same day last week

const HOUR = 60 * 60 * 1000
const NO_CACHE = { "Cache-Control": "no-cache" }

// Fail before the job timeout so the alert is still sent
axios.defaults.timeout = 60 * 1000

function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function daysAgo(days: number): Date {
  return new Date(Date.now() - days * 24 * HOUR)
}

function sumEvents(categories: { nb_events?: number | string }[]): number {
  if (!Array.isArray(categories)) {
    return 0
  }
  return categories.reduce(
    (total, category) => total + Number(category.nb_events || 0),
    0,
  )
}

function checkVolume(
  label: string,
  value: number,
  minimum: number,
  previousWeekValue: number,
): string[] {
  const alerts: string[] = []
  if (value < minimum) {
    alerts.push(`${label} : ${value} hier (minimum attendu : ${minimum})`)
  } else if (value < previousWeekValue * MAX_DROP_RATIO) {
    alerts.push(
      `${label} : ${value} hier contre ${previousWeekValue} le même jour la semaine dernière`,
    )
  }
  return alerts
}

// Matomo reports API errors with HTTP 200
async function getMatomoReport(method: string, params: Record<string, string>) {
  const data = await callMatomo({ ...params, method })
  if (data?.result === "error") {
    throw new Error(data.message)
  }
  return data
}

async function checkMatomo(): Promise<string[]> {
  const yesterday = formatDate(daysAgo(1))
  const previousWeek = formatDate(daysAgo(8))
  const params = { period: "day", date: `${previousWeek},${yesterday}` }

  const visits = await getMatomoReport("VisitsSummary.get", params)
  const events = await getMatomoReport("Events.getCategory", params)

  const visitsOf = (date: string) => Number(visits[date]?.nb_visits || 0)
  const eventsOf = (date: string) => sumEvents(events[date])

  console.log(
    `Matomo ${yesterday} : ${visitsOf(yesterday)} visites, ${eventsOf(yesterday)} évènements`,
  )

  return [
    ...checkVolume(
      "Visites Matomo",
      visitsOf(yesterday),
      MATOMO_MIN_VISITS,
      visitsOf(previousWeek),
    ),
    ...checkVolume(
      "Évènements Matomo",
      eventsOf(yesterday),
      MATOMO_MIN_EVENTS,
      eventsOf(previousWeek),
    ),
  ]
}

async function checkStatsRecorderHealth(): Promise<string[]> {
  const { data: health } = await axios.get(`${STATS_RECORDER_URL}/health`, {
    headers: NO_CACHE,
  })
  const hoursSinceLastRecord = health.last_record_at
    ? (Date.now() - new Date(health.last_record_at).getTime()) / HOUR
    : Infinity
  if (hoursSinceLastRecord > RECORDER_MAX_HOURS_SINCE_LAST_RECORD) {
    return [
      `Stats-recorder : dernier enregistrement reçu le ${health.last_record_at || "jamais"}`,
    ]
  }
  return []
}

async function checkStatsRecorderVolume(): Promise<string[]> {
  const { data: benefits } = await axios.get(`${STATS_RECORDER_URL}/benefits`, {
    headers: NO_CACHE,
    params: { start_at: daysAgo(1).toISOString() },
  })
  const recordCount = benefits.reduce(
    (total, benefit) =>
      total + Object.values<number>(benefit.events).reduce((a, b) => a + b, 0),
    0,
  )
  console.log(
    `Stats-recorder : ${recordCount} enregistrements sur les dernières 24 h`,
  )
  if (recordCount < RECORDER_MIN_RECORDS_LAST_24H) {
    return [
      `Stats-recorder : ${recordCount} enregistrements sur les dernières 24 h (minimum attendu : ${RECORDER_MIN_RECORDS_LAST_24H})`,
    ]
  }
  return []
}

async function runCheck(
  name: string,
  check: () => Promise<string[]>,
): Promise<string[]> {
  try {
    return await check()
  } catch (error) {
    return [`${name} injoignable : ${(error as Error).message}`]
  }
}

async function main() {
  const alerts = [
    ...(await runCheck("Matomo", checkMatomo)),
    ...(await runCheck("Stats-recorder /health", checkStatsRecorderHealth)),
    ...(await runCheck("Stats-recorder /benefits", checkStatsRecorderVolume)),
  ]

  if (alerts.length === 0) {
    console.log("Statistiques OK")
    return
  }

  const text = [
    ":icon-warning: [équipe-tech] Les statistiques de production semblent ne plus être collectées",
    ...alerts.map((alert) => `- ${alert}`),
    process.env.GITHUB_RUN_URL
      ? `([détail](${process.env.GITHUB_RUN_URL}))`
      : "",
  ]
    .filter(Boolean)
    .join("\n")
  console.error(text)

  const webhookUrl = process.env.MATTERMOST_ALERTING_URL
  if (webhookUrl) {
    await Mattermost.post(text, webhookUrl)
  }
  process.exitCode = 1
}

main()
