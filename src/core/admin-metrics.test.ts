import { describe, expect, it } from 'vitest';
import { computeAdminMetrics } from './admin-metrics';
import type { MetricsInput, MetricsSession, MetricsUser } from './admin-metrics';

const NOW = '2026-12-16T18:00:00Z';
const daysAgo = (d: number, hour = 14) => {
  const x = new Date(Date.parse(NOW) - d * 86_400_000);
  x.setUTCHours(hour, 0, 0, 0);
  return x.toISOString();
};
const user = (id: string, over: Partial<MetricsUser> = {}): MetricsUser => ({
  id,
  email: `${id}@x.com`,
  createdAt: daysAgo(80),
  lastSignInAt: null,
  name: null,
  ftp: 200,
  ftpSource: 'manual',
  isCoach: false,
  ...over,
});
const ride = (userId: string, d: number, over: Partial<MetricsSession> = {}): MetricsSession => ({
  userId,
  startedAt: daysAgo(d),
  finishedAt: new Date(Date.parse(daysAgo(d)) + 3_600_000).toISOString(),
  kind: 'bike_indoor',
  source: 'torq',
  workoutId: null,
  tss: 60,
  avgPower: 150,
  avgHr: 130,
  ef: 1.2,
  ftp: 200,
  best20: null,
  ...over,
});
const base = (over: Partial<MetricsInput> = {}): MetricsInput => ({
  now: NOW,
  users: [],
  sessions: [],
  plans: [],
  scheduled: [],
  aiCalls: [],
  feedback: [],
  subscriptions: [],
  stravaUserIds: [],
  waitlist: [],
  ...over,
});

describe('computeAdminMetrics', () => {
  it('cuenta activos, sesiones y horas contra el periodo anterior', () => {
    const m = computeAdminMetrics(
      base({
        users: [user('a'), user('b'), user('c')],
        sessions: [ride('a', 2), ride('a', 5), ride('b', 20), ride('b', 40), ride('c', 45)],
      }),
    );
    expect(m.totals.active30).toEqual({ value: 2, previous: 2 });
    expect(m.totals.sessions30).toEqual({ value: 3, previous: 2 });
    expect(m.totals.hours30.value).toBe(3);
  });

  it('excluye solo las cuentas de prueba, no al equipo', () => {
    const input = base({
      users: [
        user('a'),
        user('owner', { email: 'dueno@gmail.com' }),
        user('t1', { email: 'dueno+prueba@gmail.com' }),
        user('t2', { email: 'otro+torqtest1@gmail.com' }),
        user('68c9ddae-cee4-4d2f-8d0f-9553f9fe5782', { email: 'dummy@gmail.com' }),
      ],
      sessions: [ride('a', 1), ride('owner', 1), ride('t1', 1)],
    });
    expect(computeAdminMetrics(input).totals.users).toBe(2);
    expect(computeAdminMetrics(input).totals.sessions30.value).toBe(2);
    expect(computeAdminMetrics(input, { includeTests: true }).totals.users).toBe(5);
  });

  it('«esta semana» es desde el lunes, no los últimos 7 días', () => {
    // NOW es miércoles 16 dic: el lunes 14 cuenta, el jueves 10 no.
    const m = computeAdminMetrics(base({ users: [user('a'), user('b'), user('c')], sessions: [ride('a', 2), ride('a', 1), ride('b', 1), ride('c', 6), ride('c', 9)] }));
    expect(m.totals.thisWeek).toEqual({ people: 2, sessions: 3, lastWeekPeople: 1, lastWeekSessions: 2 });
  });

  it('adherencia: agendados de los últimos 28 días hechos por id o el mismo día', () => {
    const day = (d: number) => daysAgo(d).slice(0, 10);
    const m = computeAdminMetrics(
      base({
        users: [user('a')],
        sessions: [ride('a', 10, { workoutId: 'w1' }), ride('a', 5)],
        scheduled: [
          { userId: 'a', workoutId: 'w1', date: day(11) }, // hecho otro día, por id
          { userId: 'a', workoutId: 'w2', date: day(5) }, // hecho el mismo día
          { userId: 'a', workoutId: 'w3', date: day(3) }, // no hecho
          { userId: 'a', workoutId: 'w4', date: day(40) }, // fuera de la ventana
          { userId: 'a', workoutId: 'w5', date: day(0) }, // hoy: aún no cuenta
        ],
      }),
    );
    expect(m.totals.adherence).toBeCloseTo(2 / 3);
    expect(m.users[0].adherence).toBeCloseTo(2 / 3);
  });

  it('embudo y estado de cada persona', () => {
    const sessions = [0, 7, 14, 21].map((d) => ride('a', d + 1));
    const m = computeAdminMetrics(
      base({
        users: [user('a'), user('b'), user('c')],
        sessions: [...sessions, ride('b', 20)],
        plans: [{ userId: 'a', status: 'active', createdAt: daysAgo(30) }],
      }),
    );
    expect(m.funnel.map((f) => f.count)).toEqual([3, 1, 2, 1, 1]);
    const status = Object.fromEntries(m.users.map((u) => [u.id, u.status]));
    expect(status).toEqual({ a: 'activo', b: 'en riesgo', c: 'sin empezar' });
    expect(m.problems.atRisk).toBe(1);
  });

  it('progreso: fitness, FTP y eficiencia aeróbica de quien tiene datos', () => {
    const sessions = [
      ride('a', 60, { ftp: 200, ef: 1.0 }),
      ride('a', 50, { ftp: 200, ef: 1.0 }),
      ride('a', 40, { ftp: 200, ef: 1.0 }),
      ride('a', 10, { ftp: 210, ef: 1.1 }),
      ride('a', 5, { ftp: 210, ef: 1.1 }),
      ride('a', 2, { ftp: 220, ef: 1.1 }),
    ];
    const m = computeAdminMetrics(base({ users: [user('a', { ftp: 220 })], sessions }));
    const row = m.users[0];
    expect(row.ftpStart).toBe(200);
    expect(row.ftpNow).toBe(220);
    expect(row.efChangePct).toBe(10);
    expect(row.ctl).toBeGreaterThan(0);
    expect(m.progress).toMatchObject({ withData: 1, ftpUp: 1, efUp: 1, ftpMedianChangePct: 10, efMedianChangePct: 10 });
  });

  it('un FTP por defecto no cuenta como mejora', () => {
    const sessions = [1, 2, 3, 4].map((d) => ride('a', d, { ftp: 150 }));
    const m = computeAdminMetrics(base({ users: [user('a', { ftp: 250, ftpSource: 'default' })], sessions }));
    expect(m.progress.ftpMedianChangePct).toBeNull();
  });

  it('fallas: errores de la IA por tipo, comentarios y sesiones sin potencia', () => {
    const m = computeAdminMetrics(
      base({
        users: [user('a')],
        sessions: [ride('a', 1, { avgPower: 0 }), ride('a', 2)],
        aiCalls: [
          { userId: 'a', mode: 'pinon_chat', ok: false, error: 'timeout', createdAt: daysAgo(1), costUsd: 0.01 },
          { userId: 'a', mode: 'pinon_chat', ok: true, error: null, createdAt: daysAgo(2), costUsd: 0.01 },
          { userId: 'a', mode: 'create_plan', ok: true, error: null, createdAt: daysAgo(3), costUsd: 0.2 },
        ],
        feedback: [{ kind: 'problem', message: 'no conecta', screen: 'connect', createdAt: daysAgo(1) }],
        subscriptions: [{ userId: 'a', status: 'paused', paidUntil: null }],
      }),
    );
    expect(m.problems).toMatchObject({ aiErrors30: 1, aiCalls30: 3, feedbackProblems30: 1, sessionsWithoutPower30: 1, billingIssues: 1 });
    expect(m.problems.aiErrorsByMode[0]).toEqual({ mode: 'pinon_chat', errors: 1, calls: 2 });
    expect(m.usage.pinonMessages30.value).toBe(2);
    expect(m.usage.pinonUsers30).toBe(1);
    expect(m.usage.aiCost30Usd).toBe(0.22);
  });

  it('12 semanas, la última es la actual', () => {
    const m = computeAdminMetrics(base({ users: [user('a')], sessions: [ride('a', 0), ride('a', 1), ride('a', 9)] }));
    expect(m.weeks).toHaveLength(12);
    expect(m.weeks.at(-1)!.weekStart).toBe('2026-12-14');
    expect(m.weeks.at(-1)!.sessions).toBe(2);
    expect(m.weeks.at(-2)!.sessions).toBe(1);
  });
});
