// Vérifie chaque jour que les statistiques de production arrivent toujours
// dans Matomo et dans le stats-recorder, et alerte sur Mattermost sinon.
//
// Usage : npm run tools:check-statistics
// Sans MATTERMOST_STATS_ALERTING_URL, les alertes sont seulement affichées.
//
// Contexte : du 29/10 au 02/12/2026, la montée vers Vite 8 a empêché le
// chargement de Matomo sans aucune erreur visible.
import axios from "axios"

import { callMatomo } from "./custom-stats/matomo.js"
import Mattermost from "../backend/lib/mattermost-bot/mattermost.js"

const STATS_RECORDER_URL =
  process.env.STATS_RECORDER_URL ||
  "https://mes-aides.1jeune1solution.beta.gouv.fr/stats-recorder"

// Volumes habituels (fin 2026) : 7 000 à 12 000 visites et 50 000 à 150 000
// évènements Matomo par jour, environ 60 000 records par jour dans le
// stats-recorder. Les seuils laissent une large marge pour les jours creux.
const MATOMO_MIN_VISITS = 1500
const MATOMO_MIN_EVENTS = 10000
const RECORDER_MIN_RECORDS_LAST_24H = 5000
const RECORDER_MAX_HOURS_SINCE_LAST_RECORD = 6
// Une chute brutale par rapport au même jour de la semaine précédente
const MAX_DROP_RATIO = 0.5

const HOUR = 60 * 60 * 1000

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

async function checkMatomo(): Promise<string[]> {
  const yesterday = formatDate(daysAgo(1))
  const previousWeek = formatDate(daysAgo(8))
  const params = { period: "day", date: `${previousWeek},${yesterday}` }

  const visits = await callMatomo({ ...params, method: "VisitsSummary.get" })
  const events = await callMatomo({ ...params, method: "Events.getCategory" })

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

async function checkStatsRecorder(): Promise<string[]> {
  const alerts: string[] = []
  const headers = { "Cache-Control": "no-cache" }

  const { data: health } = await axios.get(`${STATS_RECORDER_URL}/health`, {
    headers,
  })
  const hoursSinceLastRecord = health.last_record_at
    ? (Date.now() - new Date(health.last_record_at).getTime()) / HOUR
    : Infinity
  if (hoursSinceLastRecord > RECORDER_MAX_HOURS_SINCE_LAST_RECORD) {
    alerts.push(
      `Stats-recorder : dernier record reçu le ${health.last_record_at || "jamais"}`,
    )
  }

  const { data: benefits } = await axios.get(`${STATS_RECORDER_URL}/benefits`, {
    headers,
    params: { start_at: daysAgo(1).toISOString() },
  })
  const recordCount = benefits.reduce(
    (total, benefit) =>
      total + Object.values<number>(benefit.events).reduce((a, b) => a + b, 0),
    0,
  )
  console.log(`Stats-recorder : ${recordCount} records sur les dernières 24 h`)
  if (recordCount < RECORDER_MIN_RECORDS_LAST_24H) {
    alerts.push(
      `Stats-recorder : ${recordCount} records sur les dernières 24 h (minimum attendu : ${RECORDER_MIN_RECORDS_LAST_24H})`,
    )
  }

  return alerts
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
    ...(await runCheck("Stats-recorder", checkStatsRecorder)),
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

  const webhookUrl = process.env.MATTERMOST_STATS_ALERTING_URL
  if (webhookUrl) {
    await Mattermost.post(text, webhookUrl)
  }
  process.exitCode = 1
}

main()
