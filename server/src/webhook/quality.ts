// Measurement quality interval math for quality.qo notes, unchanged from the
// Supabase notehub-webhook function.

export const SUB_SCORES = ['amp', 'lock', 'rep', 'plaus'] as const;
export type SubScore = typeof SUB_SCORES[number];

export interface QualityCounters {
  cycles: number;
  error_cycles: number;
  warmup_cycles: number;
  score_sum: number;
  reset_count: number | null;
  sub_amp_sum?: number | null;
  sub_lock_sum?: number | null;
  sub_rep_sum?: number | null;
  sub_plaus_sum?: number | null;
  missed_blocks?: number | null;
}

// Per-interval quality from two cumulative quality.qo notes. The mean is over
// scored cycles (warm-up excluded), as in docs/quality_soak_telemetry_work_order.md.
export function qualityInterval(cur: QualityCounters, prev: QualityCounters | null) {
  const restarted = !prev || cur.cycles < prev.cycles ||
    (cur.reset_count !== null && prev.reset_count !== null && cur.reset_count !== prev.reset_count);
  const base = restarted ? { cycles: 0, error_cycles: 0, warmup_cycles: 0, score_sum: 0 } : prev!;

  const cycles = cur.cycles - base.cycles;
  const scored = cycles - (cur.warmup_cycles - base.warmup_cycles);
  const meanScore = scored > 0 ? Math.round(((cur.score_sum - base.score_sum) / scored) * 10) / 10 : null;
  const errorPct = cycles > 0 ? Math.round(((cur.error_cycles - base.error_cycles) / cycles) * 10000) / 100 : null;

  // A counter the previous note did not carry (older webhook rows) can only
  // be diffed after a restart, when the base is zero anyway.
  const delta = (key: keyof QualityCounters): number | null => {
    const c = cur[key] as number | null | undefined;
    const p = restarted ? 0 : (prev![key] as number | null | undefined);
    return c == null || p == null ? null : c - p;
  };
  // Sub-scores are summed over every cycle, warm-up included (quality_soak.c).
  const subMean = (k: SubScore) => {
    const d = delta(`sub_${k}_sum`);
    return d === null || cycles <= 0 ? null : Math.round((d / cycles) * 10) / 10;
  };

  return {
    cycles: cycles > 0 ? cycles : null,
    meanScore,
    errorPct,
    sub: Object.fromEntries(SUB_SCORES.map((k) => [k, subMean(k)])) as Record<SubScore, number | null>,
    missedBlocks: delta('missed_blocks'),
  };
}

// alarm.qo codes (sono_board sono_app/inc/alarm_codes.h — a wire contract)
export const ALARM_CODES: Record<number, { title: string; severity: 'low' | 'medium' | 'high' }> = {
  100: { title: 'Low measurement quality', severity: 'medium' },
  101: { title: 'High measurement error rate', severity: 'high' },
  102: { title: 'Signal amplitude drifting (check transducer coupling)', severity: 'medium' },
};
