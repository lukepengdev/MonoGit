import { tForLocale } from '@/lib/i18n/locales'
import type { Locale } from '@/lib/i18n/types'
import type { RepoBloatRadar, RepoCodeStats } from '@/lib/tauri'
import {
  buildLanguageBreakdown,
  filterFilesByScope,
  formatInsightsNumber,
  type InsightsScope,
} from './insights-helpers'

export interface BuildAiSlimmingReportInput {
  repoName: string
  branchLabel: string | null
  scope: InsightsScope
  locale: Locale
  codeStats: RepoCodeStats | null
  radar: RepoBloatRadar | null
}

function formatSignedLines(delta: number): string {
  const abs = formatInsightsNumber(Math.abs(delta))
  if (delta > 0) return `+${abs}`
  if (delta < 0) return `-${abs}`
  return '0'
}

/** 生成可直接粘贴给 AI 的结构化 Markdown 代码瘦身与膨胀诊断报告。 */
export function buildAiSlimmingReport({
  repoName,
  branchLabel,
  scope,
  locale,
  codeStats,
  radar,
}: BuildAiSlimmingReportInput): string {
  const scopeLabel = tForLocale(
    locale,
    scope === 'config'
      ? 'insights.scope.includeConfig'
      : 'insights.scope.codeOnly',
  )
  const headHash =
    codeStats?.headShortHash ?? radar?.headShortHash ?? 'HEAD'
  const churnDays = radar?.churnDays ?? 90
  const staleDays = radar?.staleDays ?? 90

  const lines: string[] = [
    tForLocale(locale, 'insights.aiReport.header', { name: repoName }),
    tForLocale(locale, 'insights.aiReport.metaLine', {
      branch: branchLabel || 'HEAD',
      hash: headHash,
      scope: scopeLabel,
    }),
    '',
    tForLocale(locale, 'insights.aiReport.scaleHeading'),
  ]

  if (codeStats) {
    const breakdown = buildLanguageBreakdown(codeStats.languages, scope)
    const net30d = codeStats.recent30dAdded - codeStats.recent30dDeleted
    lines.push(
      tForLocale(locale, 'insights.aiReport.scaleLine', {
        sloc: formatInsightsNumber(breakdown.totalSloc),
        total: formatInsightsNumber(breakdown.totalLines),
        files: formatInsightsNumber(breakdown.totalFiles),
      }),
      tForLocale(locale, 'insights.aiReport.recent30dLine', {
        added: formatInsightsNumber(codeStats.recent30dAdded),
        deleted: formatInsightsNumber(codeStats.recent30dDeleted),
        net: formatSignedLines(net30d),
      }),
    )

    lines.push('', tForLocale(locale, 'insights.aiReport.languagesHeading'))
    if (breakdown.items.length === 0) {
      lines.push(tForLocale(locale, 'insights.aiReport.noneItem'))
    } else {
      for (const lang of breakdown.items.slice(0, 6)) {
        lines.push(
          `- ${lang.name}: ${formatInsightsNumber(lang.sloc)} SLOC (${lang.sharePct.toFixed(1)}%) · ${formatInsightsNumber(lang.files)} files`,
        )
      }
    }

    const topFiles = filterFilesByScope(codeStats.largestFiles, scope).slice(0, 5)
    lines.push('', tForLocale(locale, 'insights.aiReport.oversizedHeading'))
    if (topFiles.length === 0) {
      lines.push(tForLocale(locale, 'insights.aiReport.noneItem'))
    } else {
      topFiles.forEach((file, idx) => {
        lines.push(
          `${idx + 1}. \`${file.path}\` (${file.languageName}) — ${formatInsightsNumber(file.totalLines)} lines / ${formatInsightsNumber(file.sloc)} SLOC`,
        )
      })
    }
  } else {
    lines.push(tForLocale(locale, 'insights.aiReport.noneItem'))
  }

  lines.push(
    '',
    tForLocale(locale, 'insights.aiReport.churnHeading', {
      days: String(churnDays),
    }),
  )
  const churnTop = (radar?.churnFiles ?? []).slice(0, 8)
  if (churnTop.length === 0) {
    lines.push(tForLocale(locale, 'insights.aiReport.noneItem'))
  } else {
    churnTop.forEach((file, idx) => {
      lines.push(
        `${idx + 1}. \`${file.path}\` (${file.languageName}) — ${formatInsightsNumber(file.commits)} commits · +${formatInsightsNumber(file.additions)} / -${formatInsightsNumber(file.deletions)}`,
      )
    })
  }

  lines.push(
    '',
    tForLocale(locale, 'insights.aiReport.staleHeading', {
      days: String(staleDays),
    }),
  )
  const staleTop = (radar?.staleFiles ?? []).slice(0, 8)
  if (staleTop.length === 0) {
    lines.push(tForLocale(locale, 'insights.aiReport.noneItem'))
  } else {
    staleTop.forEach((file, idx) => {
      lines.push(
        `${idx + 1}. \`${file.path}\` (${file.languageName}) — ${formatInsightsNumber(file.sloc)} SLOC · ${formatInsightsNumber(file.staleDays)}d stale`,
      )
    })
  }

  lines.push(
    '',
    tForLocale(locale, 'insights.aiReport.promptHeading'),
    tForLocale(locale, 'insights.aiReport.promptLine1'),
    tForLocale(locale, 'insights.aiReport.promptLine2'),
  )

  return lines.join('\n')
}
