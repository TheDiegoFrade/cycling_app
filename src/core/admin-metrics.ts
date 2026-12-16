// Métricas del negocio para el dueño (pantalla Admin → Métricas). La función
// admin-metrics manda los datos crudos (solo administradores) y aquí se
// calcula todo, sin red, para poder probarlo. Cuatro preguntas:
//  1. ¿Llega gente y se activa? (registro → plan → primera sesión → sigue)
//  2. ¿Entrenan? (activos, sesiones, horas, adherencia al plan)
//  3. ¿Mejoran como ciclistas? (fitness/CTL, FTP, eficiencia aeróbica)
//  4. ¿Algo falla? (errores de la IA, comentarios de problemas, cobro)
import { computePmc } from '../engine/pmc';
import { addDaysKey, localDateKey } from './day-key';

export const METRICS_TZ = 'America/Mexico_City';

export interface MetricsUser {
  id: string;
  email: string;
  createdAt: string;
  lastSignInAt: string | null;
  name: string | null;
  ftp: number | null;
  ftpSource: string | null;
  isCoach: boolean;
}

/** Cuentas que solo sirven para probar la app (no son personas que
 * entrenan): fuera de las métricas salvo que se pidan. El equipo (Diego,
 * Andrea, Joe) sí cuenta: entrenan con Torq de verdad. */
const TEST_USER_IDS = new Set([
  '68c9ddae-cee4-4d2f-8d0f-9553f9fe5782', // usuario dummy de pruebas
  'b73d7ff9-adcb-494a-98fb-c94fdc509b3b', // cuenta de pruebas de Joe
]);

export function isTestAccount(u: { id: string; email: string }): boolean {
  return TEST_USER_IDS.has(u.id) || /\+[^@]*(prueba|test)/i.test(u.email);
}

export interface MetricsSession {
  userId: string;
  startedAt: string;
  finishedAt: string | null;
  kind: string | null;
  source: string | null;
  workoutId: string | null;
  tss: number | null;
  avgPower: number | null;
  avgHr: number | null;
  ef: number | null;
  ftp: number | null;
  best20: number | null;
}

export interface MetricsPlan {
  userId: string;
  status: string;
  createdAt: string;
}

/** Un entreno agendado en el calendario de alguien (tabla workouts). */
export interface MetricsScheduled {
  userId: string;
  workoutId: string;
  date: string;
}

export interface MetricsAiCall {
  userId: string;
  mode: string;
  ok: boolean;
  error: string | null;
  createdAt: string;
  costUsd: number | null;
}

export interface MetricsFeedback {
  kind: string;
  message: string;
  screen: string | null;
  createdAt: string;
}

export interface MetricsInput {
  now: string;
  users: MetricsUser[];
  sessions: MetricsSession[];
  plans: MetricsPlan[];
  scheduled: MetricsScheduled[];
  aiCalls: MetricsAiCall[];
  feedback: MetricsFeedback[];
  subscriptions: { userId: string; status: string; paidUntil: string | null }[];
  stravaUserIds: string[];
  waitlist: { createdAt: string; invitedAt: string | null }[];
}

export interface Delta {
  value: number;
  previous: number;
}

export interface WeekPoint {
  weekStart: string;
  sessions: number;
  activeUsers: number;
  hours: number;
  newUsers: number;
}

export interface UserRow {
  id: string;
  label: string;
  email: string;
  createdAt: string;
  lastSession: string | null;
  sessions30: number;
  hours30: number;
  adherence: number | null;
  ctl: number | null;
  ctlChange: number | null;
  ftpStart: number | null;
  ftpNow: number | null;
  efChangePct: number | null;
  pinon30: number;
  plan: string | null;
  subscription: string | null;
  status: 'activo' | 'en riesgo' | 'inactivo' | 'sin empezar';
}

export interface AdminMetrics {
  generatedAt: string;
  totals: {
    users: number;
    newUsers30: Delta;
    /** Semana de calendario (desde el lunes), como las gráficas. */
    thisWeek: { people: number; sessions: number; lastWeekPeople: number; lastWeekSessions: number };
    active30: Delta;
    sessions30: Delta;
    hours30: Delta;
    activePlans: number;
    adherence: number | null;
    paying: number;
    waitlistPending: number;
  };
  funnel: { label: string; count: number }[];
  weeks: WeekPoint[];
  usage: {
    pinonMessages30: Delta;
    pinonUsers30: number;
    plansCreated30: number;
    weeklyEvals30: number;
    stravaConnected: number;
    sources: { label: string; count: number }[];
    aiCost30Usd: number;
  };
  progress: {
    withData: number;
    ctlUp: number;
    ctlMedianChange: number | null;
    ftpUp: number;
    ftpMedianChangePct: number | null;
    efUp: number;
    efMedianChangePct: number | null;
  };
  problems: {
    aiErrors30: number;
    aiCalls30: number;
    aiErrorsByMode: { mode: string; errors: number; calls: number }[];
    recentAiErrors: { mode: string; error: string; createdAt: string }[];
    feedbackProblems30: number;
    recentFeedback: MetricsFeedback[];
    sessionsWithoutPower30: number;
    atRisk: number;
    abandonedPlans30: number;
    billingIssues: number;
  };
  users: UserRow[];
}

const DAY = 86_400_000;
const SOURCE_LABELS: Record<string, string> = { torq: 'En Torq (rodillo)', fit_upload: 'Archivo .FIT', manual: 'Registrada a mano', strava: 'Strava' };
const MODE_LABELS: Record<string, string> = {
  create_plan: 'Crear plan',
  weekly_eval: 'Evaluación semanal',
  pinon_chat: 'Chat de Piñón',
  monthly_self: 'Reporte mensual',
  coach_week: 'Semana del coach',
  publish_block: 'Publicar bloque',
};
export const modeLabel = (mode: string) => MODE_LABELS[mode] ?? mode;

const t = (iso: string) => Date.parse(iso);
const dayKey = (iso: string) => localDateKey(new Date(iso), METRICS_TZ);

function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function durationHours(s: MetricsSession): number {
  if (!s.finishedAt) return 0;
  const h = (t(s.finishedAt) - t(s.startedAt)) / 3_600_000;
  return h > 0 && h < 12 ? h : 0;
}

const isBike = (s: MetricsSession) => s.kind !== 'strength' && s.kind !== 'mobility';

/** Lunes (YYYY-MM-DD) de la semana de una clave de día. */
function mondayOf(key: string): string {
  const [y, m, d] = key.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return addDaysKey(key, -((dow + 6) % 7));
}

/** Adherencia: de los entrenos agendados en los últimos 28 días (sin hoy),
 * cuántos se hicieron. Cuenta como hecho si hay una sesión de ese entreno o
 * cualquier sesión ese mismo día (un .FIT subido, una rodada cambiada). */
export const ADHERENCE_DAYS = 28;
function adherenceOf(scheduled: MetricsScheduled[], doneWorkoutIds: Set<string>, sessionDays: Set<string>, todayKey: string): { due: number; done: number } {
  const from = addDaysKey(todayKey, -ADHERENCE_DAYS);
  const due = scheduled.filter((w) => w.date >= from && w.date < todayKey);
  return { due: due.length, done: due.filter((w) => doneWorkoutIds.has(w.workoutId) || sessionDays.has(w.date)).length };
}

/** Promedio de los primeros y los últimos `n` valores (orden cronológico). */
function firstLast(values: number[], n = 3): { first: number; last: number } | null {
  if (values.length < n * 2) return null;
  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  return { first: avg(values.slice(0, n)), last: avg(values.slice(-n)) };
}

export function computeAdminMetrics(input: MetricsInput, opts: { includeTests?: boolean } = {}): AdminMetrics {
  const now = t(input.now);
  const todayKey = dayKey(input.now);
  const users = input.users.filter((u) => opts.includeTests || !isTestAccount(u));
  const ids = new Set(users.map((u) => u.id));
  const sessions = input.sessions.filter((s) => ids.has(s.userId)).sort((a, b) => t(a.startedAt) - t(b.startedAt));
  const plans = input.plans.filter((p) => ids.has(p.userId));
  const aiCalls = input.aiCalls.filter((c) => ids.has(c.userId));
  const subs = input.subscriptions.filter((s) => ids.has(s.userId));

  const within = (iso: string, fromDays: number, toDays = 0) => {
    const x = t(iso);
    return x > now - fromDays * DAY && x <= now - toDays * DAY;
  };
  const delta = (fn: (from: number, to: number) => number, days: number): Delta => ({ value: fn(days, 0), previous: fn(days * 2, days) });
  const activeIn = (from: number, to: number) => new Set(sessions.filter((s) => within(s.startedAt, from, to)).map((s) => s.userId)).size;
  const sessionsIn = (from: number, to: number) => sessions.filter((s) => within(s.startedAt, from, to)).length;
  const hoursIn = (from: number, to: number) => Math.round(sessions.filter((s) => within(s.startedAt, from, to)).reduce((a, s) => a + durationHours(s), 0) * 10) / 10;

  const byUser = new Map<string, MetricsSession[]>();
  for (const s of sessions) byUser.set(s.userId, [...(byUser.get(s.userId) ?? []), s]);
  const doneIds = new Map<string, Set<string>>();
  for (const s of sessions) if (s.workoutId) (doneIds.get(s.userId) ?? doneIds.set(s.userId, new Set()).get(s.userId)!).add(s.workoutId);
  const activePlan = new Map(plans.filter((p) => p.status === 'active').map((p) => [p.userId, p]));
  const pinonByUser = new Map<string, number>();
  for (const c of aiCalls) if (c.mode === 'pinon_chat' && within(c.createdAt, 30)) pinonByUser.set(c.userId, (pinonByUser.get(c.userId) ?? 0) + 1);
  const subByUser = new Map(subs.map((s) => [s.userId, s.status]));
  const scheduledByUser = new Map<string, MetricsScheduled[]>();
  for (const w of input.scheduled) if (ids.has(w.userId)) scheduledByUser.set(w.userId, [...(scheduledByUser.get(w.userId) ?? []), w]);

  // ── Por persona ─────────────────────────────────────────────────────────
  let adherenceDue = 0;
  let adherenceDone = 0;
  const ctlChanges: number[] = [];
  const ftpChanges: number[] = [];
  const efChanges: number[] = [];
  let withData = 0;
  const rows: UserRow[] = users.map((u) => {
    const mine = byUser.get(u.id) ?? [];
    const bike = mine.filter(isBike);
    const last = mine.at(-1)?.startedAt ?? null;
    const plan = activePlan.get(u.id) ?? null;
    const a = adherenceOf(scheduledByUser.get(u.id) ?? [], doneIds.get(u.id) ?? new Set(), new Set(mine.map((s) => dayKey(s.startedAt))), todayKey);
    adherenceDue += a.due;
    adherenceDone += a.done;
    const adherence = a.due ? a.done / a.due : null;

    // Fitness (CTL): la serie hasta hoy, comparada con hace 6 semanas.
    let ctl: number | null = null;
    let ctlChange: number | null = null;
    const tssEntries = bike.filter((s) => (s.tss ?? 0) > 0).map((s) => ({ dateKey: dayKey(s.startedAt), tss: s.tss! }));
    if (tssEntries.length) {
      const pmc = computePmc([...tssEntries, { dateKey: todayKey, tss: 0 }]);
      ctl = Math.round(pmc.at(-1)!.ctl * 10) / 10;
      const sixWeeksAgo = addDaysKey(todayKey, -42);
      const before = pmc.find((p) => p.dateKey === sixWeeksAgo);
      ctlChange = Math.round((ctl - (before?.ctl ?? 0)) * 10) / 10;
    }

    // FTP: el de su primera sesión contra el de hoy.
    const ftpStart = bike.find((s) => (s.ftp ?? 0) > 0)?.ftp ?? null;
    const ftpNow = u.ftp ?? bike.at(-1)?.ftp ?? null;

    // Eficiencia aeróbica (watts por latido): primeras vs últimas sesiones
    // con potencia y pulso. Sube = mejor base aeróbica.
    const efs = firstLast(bike.filter((s) => (s.ef ?? 0) > 0).map((s) => s.ef!));
    const efChangePct = efs ? Math.round(((efs.last - efs.first) / efs.first) * 1000) / 10 : null;

    if (bike.length >= 4) {
      withData++;
      if (ctlChange !== null) ctlChanges.push(ctlChange);
      if (ftpStart && ftpNow && u.ftpSource !== 'default') ftpChanges.push(((ftpNow - ftpStart) / ftpStart) * 100);
      if (efChangePct !== null) efChanges.push(efChangePct);
    }

    const sessions30 = mine.filter((s) => within(s.startedAt, 30)).length;
    const daysSinceLast = last ? (now - t(last)) / DAY : Infinity;
    const status: UserRow['status'] = !mine.length ? 'sin empezar' : daysSinceLast <= 10 ? 'activo' : daysSinceLast <= 30 ? 'en riesgo' : 'inactivo';
    return {
      id: u.id,
      label: u.name?.trim() || u.email.split('@')[0],
      email: u.email,
      createdAt: u.createdAt,
      lastSession: last,
      sessions30,
      hours30: Math.round(mine.filter((s) => within(s.startedAt, 30)).reduce((a, s) => a + durationHours(s), 0) * 10) / 10,
      adherence,
      ctl,
      ctlChange,
      ftpStart,
      ftpNow,
      efChangePct,
      pinon30: pinonByUser.get(u.id) ?? 0,
      plan: plan ? 'activo' : plans.some((p) => p.userId === u.id) ? 'abandonado' : null,
      subscription: subByUser.get(u.id) ?? null,
      status,
    };
  });
  rows.sort((a, b) => (b.lastSession ? t(b.lastSession) : 0) - (a.lastSession ? t(a.lastSession) : 0));

  // ── Embudo ──────────────────────────────────────────────────────────────
  const withPlan = new Set(plans.map((p) => p.userId));
  const trained = new Set(sessions.map((s) => s.userId));
  const weeksTrained = new Map<string, Set<string>>();
  for (const s of sessions) (weeksTrained.get(s.userId) ?? weeksTrained.set(s.userId, new Set()).get(s.userId)!).add(mondayOf(dayKey(s.startedAt)));
  const funnel = [
    { label: 'Se registraron', count: users.length },
    { label: 'Armaron un plan', count: users.filter((u) => withPlan.has(u.id)).length },
    { label: 'Hicieron su primera sesión', count: users.filter((u) => trained.has(u.id)).length },
    { label: 'Entrenaron 4 semanas o más', count: users.filter((u) => (weeksTrained.get(u.id)?.size ?? 0) >= 4).length },
    { label: 'Activos (últimos 10 días)', count: rows.filter((r) => r.status === 'activo').length },
  ];

  // ── Semanas (las últimas 12, la actual incluida) ───────────────────────
  const thisMonday = mondayOf(todayKey);
  const weeks: WeekPoint[] = [];
  for (let i = 11; i >= 0; i--) {
    const weekStart = addDaysKey(thisMonday, -7 * i);
    const weekEnd = addDaysKey(weekStart, 7);
    const inWeek = sessions.filter((s) => {
      const k = dayKey(s.startedAt);
      return k >= weekStart && k < weekEnd;
    });
    weeks.push({
      weekStart,
      sessions: inWeek.length,
      activeUsers: new Set(inWeek.map((s) => s.userId)).size,
      hours: Math.round(inWeek.reduce((a, s) => a + durationHours(s), 0) * 10) / 10,
      newUsers: users.filter((u) => {
        const k = dayKey(u.createdAt);
        return k >= weekStart && k < weekEnd;
      }).length,
    });
  }

  // ── Uso de la app ───────────────────────────────────────────────────────
  const calls30 = aiCalls.filter((c) => within(c.createdAt, 30));
  const pinonIn = (from: number, to: number) => aiCalls.filter((c) => c.mode === 'pinon_chat' && within(c.createdAt, from, to)).length;
  const sourceCounts = new Map<string, number>();
  for (const s of sessions) if (within(s.startedAt, 90)) sourceCounts.set(s.source ?? 'otro', (sourceCounts.get(s.source ?? 'otro') ?? 0) + 1);

  // ── Fallas ──────────────────────────────────────────────────────────────
  const modeStats = new Map<string, { errors: number; calls: number }>();
  for (const c of calls30) {
    const m = modeStats.get(c.mode) ?? { errors: 0, calls: 0 };
    m.calls++;
    if (!c.ok) m.errors++;
    modeStats.set(c.mode, m);
  }
  const feedback30 = input.feedback.filter((f) => within(f.createdAt, 30));

  const sessions30 = sessions.filter((s) => within(s.startedAt, 30));
  return {
    generatedAt: input.now,
    totals: {
      users: users.length,
      newUsers30: delta((from, to) => users.filter((u) => within(u.createdAt, from, to)).length, 30),
      thisWeek: {
        people: weeks[11].activeUsers,
        sessions: weeks[11].sessions,
        lastWeekPeople: weeks[10].activeUsers,
        lastWeekSessions: weeks[10].sessions,
      },
      active30: delta(activeIn, 30),
      sessions30: delta(sessionsIn, 30),
      hours30: delta(hoursIn, 30),
      activePlans: activePlan.size,
      adherence: adherenceDue ? adherenceDone / adherenceDue : null,
      paying: subs.filter((s) => s.status === 'authorized').length,
      waitlistPending: input.waitlist.filter((w) => !w.invitedAt).length,
    },
    funnel,
    weeks,
    usage: {
      pinonMessages30: delta(pinonIn, 30),
      pinonUsers30: pinonByUser.size,
      plansCreated30: plans.filter((p) => within(p.createdAt, 30)).length,
      weeklyEvals30: calls30.filter((c) => c.mode === 'weekly_eval' && c.ok).length,
      stravaConnected: input.stravaUserIds.filter((id) => ids.has(id)).length,
      sources: [...sourceCounts].map(([k, count]) => ({ label: SOURCE_LABELS[k] ?? k, count })).sort((a, b) => b.count - a.count),
      aiCost30Usd: Math.round(calls30.reduce((a, c) => a + (c.costUsd ?? 0), 0) * 100) / 100,
    },
    progress: {
      withData,
      ctlUp: ctlChanges.filter((x) => x > 0).length,
      ctlMedianChange: median(ctlChanges),
      ftpUp: ftpChanges.filter((x) => x > 0).length,
      ftpMedianChangePct: median(ftpChanges),
      efUp: efChanges.filter((x) => x > 0).length,
      efMedianChangePct: median(efChanges),
    },
    problems: {
      aiErrors30: calls30.filter((c) => !c.ok).length,
      aiCalls30: calls30.length,
      aiErrorsByMode: [...modeStats].map(([mode, m]) => ({ mode, ...m })).sort((a, b) => b.errors - a.errors || b.calls - a.calls),
      recentAiErrors: aiCalls
        .filter((c) => !c.ok)
        .sort((a, b) => t(b.createdAt) - t(a.createdAt))
        .slice(0, 8)
        .map((c) => ({ mode: c.mode, error: c.error ?? 'sin detalle', createdAt: c.createdAt })),
      feedbackProblems30: feedback30.filter((f) => f.kind === 'problem').length,
      recentFeedback: [...input.feedback].sort((a, b) => t(b.createdAt) - t(a.createdAt)).slice(0, 8),
      sessionsWithoutPower30: sessions30.filter((s) => s.source === 'torq' && isBike(s) && !(s.avgPower ?? 0)).length,
      atRisk: rows.filter((r) => r.status === 'en riesgo').length,
      abandonedPlans30: plans.filter((p) => p.status === 'abandoned' && within(p.createdAt, 30)).length,
      // pausada = Stripe no pudo cobrar (ver core/access.ts)
      billingIssues: subs.filter((s) => s.status === 'paused').length,
    },
    users: rows,
  };
}
