/**
 * Server-aggregate lead counts (totalAll + stageCounts from GET /api/leads,
 * cached server-side and held in App state). Headline counts must use these,
 * never the loaded page length: the list loads 100/page, so a loaded-page
 * count dresses 100 up as the CRM total (Dashboard/Import bug, 22 Dec 2026).
 * Metrics that can only be derived from loaded rows (hot, score bands, MRR)
 * stay loaded-page values and are labelled as such via loadedPageLabel.
 */
export interface LeadCountProps {
  /** Server total across all stages (unfiltered), 0/undefined = unknown. */
  totalAll?: number;
  /** Server per-stage aggregate counts. */
  stageCounts?: Record<string, number>;
}

export function serverTotalLeads(props: LeadCountProps, loadedCount: number): number {
  const stageSum = props.stageCounts
    ? Object.values(props.stageCounts).reduce((a, b) => a + Number(b || 0), 0)
    : 0;
  const total = Number(props.totalAll || 0) || stageSum;
  return total > 0 ? total : loadedCount;
}

export function serverStageCount(
  props: LeadCountProps,
  stage: string,
  loadedStageCount: number
): number {
  if (!props.stageCounts || Object.keys(props.stageCounts).length === 0) return loadedStageCount;
  return Number(props.stageCounts[stage] || 0);
}

export function serverStageSum(
  props: LeadCountProps,
  stages: string[],
  loadedCount: number
): number {
  // A stage absent from the GROUP BY aggregate has zero leads; only an
  // absent/empty aggregate falls back to the loaded-page count.
  if (!props.stageCounts || Object.keys(props.stageCounts).length === 0) return loadedCount;
  return stages.reduce((a, s) => a + Number(props.stageCounts?.[s] || 0), 0);
}

/** "loaded page (100 of 3,100)" when the loaded set is a slice, else null. */
export function loadedPageLabel(props: LeadCountProps, loadedCount: number): string | null {
  const total = serverTotalLeads(props, loadedCount);
  return total > loadedCount ? `loaded page (${loadedCount.toLocaleString()} of ${total.toLocaleString()})` : null;
}
