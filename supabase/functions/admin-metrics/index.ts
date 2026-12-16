// Métricas del negocio (solo administradores): manda los datos crudos que
// necesita la pantalla Admin → Métricas; el cálculo vive en
// src/core/admin-metrics.ts (se prueba sin red). Solo lectura.
//
// body: {} → { now, users, sessions, plans, scheduled, aiCalls, feedback, subscriptions, stravaUserIds, waitlist }
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { corsHeaders } from '../_shared/cors.ts';
import { getUserId } from '../_shared/strava.ts';
import { ADMIN_USER_IDS, COMP_USER_IDS } from '../_shared/coach-access.ts';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

/** Lee todas las filas de una consulta, de 1000 en 1000. */
// deno-lint-ignore no-explicit-any
async function all<T>(query: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await query(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
    if (!data || data.length < 1000) return out;
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  try {
    const userId = await getUserId(req);
    if (!ADMIN_USER_IDS.has(userId)) return json({ error: 'solo administradores' }, 403);
    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const now = new Date();
    const since = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();

    const authUsers: { id: string; email?: string; created_at: string; last_sign_in_at?: string | null }[] = [];
    for (let page = 1; ; page++) {
      const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
      if (error) throw new Error(error.message);
      authUsers.push(...data.users);
      if (data.users.length < 1000) break;
    }

    const [profiles, sessions, plans, scheduled, calls, feedback, subs, strava, waitlist] = await Promise.all([
      all((a, b) => admin.from('profiles').select('user_id, name, ftp, ftp_source, is_coach').range(a, b)),
      all((a, b) =>
        admin
          .from('sessions')
          .select('user_id, started_at, finished_at, kind, source, workout_id, training_stress_score, avg_power, avg_hr, efficiency_factor, ftp, best_20min_power')
          .gte('started_at', since(400))
          .order('started_at')
          .range(a, b),
      ),
      all((a, b) => admin.from('training_plans').select('user_id, status, created_at').range(a, b)),
      // entrenos agendados de los últimos 35 días (para la adherencia)
      all((a, b) =>
        admin
          .from('workouts')
          .select('id, user_id, data->>scheduledDate')
          .gte('data->>scheduledDate', since(35).slice(0, 10))
          .lte('data->>scheduledDate', now.toISOString().slice(0, 10))
          .range(a, b),
      ),
      all((a, b) => admin.from('coach_calls').select('user_id, mode, ok, error, created_at, cost_usd').gte('created_at', since(90)).order('created_at').range(a, b)),
      all((a, b) => admin.from('feedback').select('kind, message, screen, created_at').gte('created_at', since(90)).range(a, b)),
      all((a, b) => admin.from('subscriptions').select('user_id, status, paid_until').range(a, b)),
      all((a, b) => admin.from('strava_connections').select('user_id').range(a, b)),
      all((a, b) => admin.from('waitlist').select('created_at, invited_at').range(a, b)),
    ]);

    // deno-lint-ignore no-explicit-any
    const prof = new Map((profiles as any[]).map((p) => [p.user_id, p]));
    const num = (x: unknown) => (x === null || x === undefined ? null : Number(x));
    return json({
      now: now.toISOString(),
      users: authUsers.map((u) => {
        const p = prof.get(u.id);
        return {
          id: u.id,
          email: u.email ?? '',
          createdAt: u.created_at,
          lastSignInAt: u.last_sign_in_at ?? null,
          name: p?.name ?? null,
          ftp: p?.ftp ?? null,
          ftpSource: p?.ftp_source ?? null,
          isCoach: p?.is_coach === true,
          team: COMP_USER_IDS.has(u.id) || ADMIN_USER_IDS.has(u.id),
        };
      }),
      // deno-lint-ignore no-explicit-any
      sessions: (sessions as any[]).map((s) => ({
        userId: s.user_id,
        startedAt: s.started_at,
        finishedAt: s.finished_at,
        kind: s.kind,
        source: s.source,
        workoutId: s.workout_id,
        tss: num(s.training_stress_score),
        avgPower: num(s.avg_power),
        avgHr: num(s.avg_hr),
        ef: num(s.efficiency_factor),
        ftp: num(s.ftp),
        best20: num(s.best_20min_power),
      })),
      // deno-lint-ignore no-explicit-any
      plans: (plans as any[]).map((p) => ({ userId: p.user_id, status: p.status, createdAt: p.created_at })),
      // deno-lint-ignore no-explicit-any
      scheduled: (scheduled as any[]).filter((w) => typeof w.scheduledDate === 'string').map((w) => ({ userId: w.user_id, workoutId: w.id, date: w.scheduledDate })),
      // deno-lint-ignore no-explicit-any
      aiCalls: (calls as any[]).map((c) => ({ userId: c.user_id, mode: c.mode, ok: c.ok, error: c.error, createdAt: c.created_at, costUsd: num(c.cost_usd) })),
      // deno-lint-ignore no-explicit-any
      feedback: (feedback as any[]).map((f) => ({ kind: f.kind, message: f.message, screen: f.screen, createdAt: f.created_at })),
      // deno-lint-ignore no-explicit-any
      subscriptions: (subs as any[]).map((s) => ({ userId: s.user_id, status: s.status, paidUntil: s.paid_until })),
      // deno-lint-ignore no-explicit-any
      stravaUserIds: (strava as any[]).map((s) => s.user_id),
      // deno-lint-ignore no-explicit-any
      waitlist: (waitlist as any[]).map((w) => ({ createdAt: w.created_at, invitedAt: w.invited_at })),
    });
  } catch (err) {
    console.error('[admin-metrics]', err);
    const message = err instanceof Error ? err.message : String(err);
    return json({ error: message }, /token|jwt|auth/i.test(message) ? 401 : 500);
  }
});
