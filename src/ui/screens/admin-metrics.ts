// Métricas (solo administradores): ¿llega gente, entrena, mejora como
// ciclista y algo falla? Los datos los manda la función admin-metrics y el
// cálculo vive en core/admin-metrics.ts.
import { ADHERENCE_DAYS, computeAdminMetrics, modeLabel } from '../../core/admin-metrics';
import type { AdminMetrics, Delta, MetricsInput, UserRow, WeekPoint } from '../../core/admin-metrics';
import { fetchMetricsInput } from '../../sync/admin-metrics';
import { appState } from '../state';
import { escapeHtml } from '../workout-cover';

const nf = new Intl.NumberFormat('es-MX', { maximumFractionDigits: 1 });
const pct = (x: number | null) => (x === null ? '—' : `${Math.round(x * 100)} %`);
const signed = (x: number | null, unit = '') => (x === null ? '—' : `${x > 0 ? '+' : ''}${nf.format(x)}${unit}`);
const shortDate = (iso: string) => new Date(iso).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', timeZone: 'America/Mexico_City' });
const dateTime = (iso: string) => new Date(iso).toLocaleString('es-MX', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'America/Mexico_City' });
const weekLabel = (key: string) => {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', timeZone: 'UTC' });
};

function deltaHtml(d: Delta, unit = ''): string {
  const diff = Math.round((d.value - d.previous) * 10) / 10;
  if (diff === 0) return `<span class="metric-delta">igual que los ${unit || '30'} días anteriores</span>`;
  const cls = diff > 0 ? 'up' : 'down';
  return `<span class="metric-delta ${cls}">${diff > 0 ? '▲' : '▼'} ${nf.format(Math.abs(diff))} vs. los ${unit || '30'} días anteriores</span>`;
}

function tile(label: string, value: string, extra = '', hint = ''): string {
  return `<div class="metric-tile"${hint ? ` title="${escapeHtml(hint)}"` : ''}>
    <span class="metric-label">${label}</span>
    <span class="metric-value num">${value}</span>
    ${extra}
  </div>`;
}

/** Barras por semana, una sola serie (sin leyenda). */
function weekBars(weeks: WeekPoint[], key: 'sessions' | 'activeUsers' | 'hours' | 'newUsers', title: string, unit: string): string {
  const W = 560;
  const H = 150;
  const padL = 28;
  const padB = 22;
  const padT = 14;
  const max = Math.max(1, ...weeks.map((w) => w[key]));
  const niceMax = max <= 5 ? max : Math.ceil(max / 5) * 5;
  const slot = (W - padL) / weeks.length;
  const bw = Math.max(6, slot - 8);
  const y = (v: number) => padT + (H - padT - padB) * (1 - v / niceMax);
  const bars = weeks
    .map((w, i) => {
      const x = padL + i * slot + (slot - bw) / 2;
      const v = w[key];
      const top = y(v);
      const h = H - padB - top;
      const tip = `Semana del ${weekLabel(w.weekStart)}: ${nf.format(v)} ${unit}`;
      return `<g class="metric-bar" data-tip="${escapeHtml(tip)}">
        <rect class="hit" x="${padL + i * slot}" y="${padT}" width="${slot}" height="${H - padT - padB}" fill="transparent"></rect>
        ${v > 0 ? `<path d="M${x},${H - padB} V${top + Math.min(4, h)} q0,-4 4,-4 h${bw - 8} q4,0 4,4 V${H - padB} Z" class="bar${i === weeks.length - 1 ? ' current' : ''}"></path>` : ''}
        ${i % 2 === weeks.length % 2 ? '' : `<text x="${padL + i * slot + slot / 2}" y="${H - 6}" text-anchor="middle" class="axis">${weekLabel(w.weekStart)}</text>`}
      </g>`;
    })
    .join('');
  const grid = [0, niceMax / 2, niceMax]
    .map((v) => `<line x1="${padL}" x2="${W}" y1="${y(v)}" y2="${y(v)}" class="grid"></line><text x="${padL - 6}" y="${y(v) + 4}" text-anchor="end" class="axis">${nf.format(v)}</text>`)
    .join('');
  const total = weeks.reduce((a, w) => a + w[key], 0);
  return `<figure class="metric-chart">
    <figcaption><span>${title}</span><span class="hint">${nf.format(total)} en 12 semanas · la última es la actual</span></figcaption>
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(title)}">${grid}${bars}</svg>
  </figure>`;
}

function hbars(rows: { label: string; count: number }[], of?: number): string {
  const max = Math.max(1, ...rows.map((r) => r.count));
  return `<div class="metric-hbars">${rows
    .map(
      (r) => `<div class="metric-hbar">
        <span class="metric-hbar-label">${escapeHtml(r.label)}</span>
        <span class="metric-hbar-track"><span class="metric-hbar-fill" style="width:${(r.count / max) * 100}%"></span></span>
        <span class="metric-hbar-value num">${r.count}${of ? `<span class="metric-hbar-pct">${Math.round((r.count / of) * 100)} %</span>` : ''}</span>
      </div>`,
    )
    .join('')}</div>`;
}

const SUBSCRIPTION: Record<string, string> = { authorized: 'pagando', pending: 'pendiente', paused: 'pausada (sin cobro)', cancelled: 'cancelada' };

const STATUS_CLASS: Record<UserRow['status'], string> = { activo: 'ok', 'en riesgo': 'warn', inactivo: 'bad', 'sin empezar': 'muted' };

function userRowHtml(u: UserRow): string {
  return `<tr>
    <td><span class="metric-user">${escapeHtml(u.label)}</span><span class="hint">${escapeHtml(u.email)}</span></td>
    <td><span class="metric-status ${STATUS_CLASS[u.status]}">${u.status}</span></td>
    <td>${u.lastSession ? shortDate(u.lastSession) : '—'}</td>
    <td class="num">${u.sessions30}</td>
    <td class="num">${nf.format(u.hours30)}</td>
    <td class="num">${pct(u.adherence)}</td>
    <td class="num">${u.ctl === null ? '—' : `${nf.format(u.ctl)} <span class="hint">${signed(u.ctlChange)}</span>`}</td>
    <td class="num">${u.ftpStart && u.ftpNow ? `${u.ftpStart} → ${u.ftpNow}` : u.ftpNow ?? '—'}</td>
    <td class="num">${signed(u.efChangePct, ' %')}</td>
    <td class="num">${u.pinon30}</td>
    <td>${u.plan ?? '—'}</td>
    <td>${u.subscription ? escapeHtml(SUBSCRIPTION[u.subscription] ?? u.subscription) : '—'}</td>
  </tr>`;
}

export function metricsHtml(m: AdminMetrics, includeTests: boolean): string {
  const t = m.totals;
  const p = m.progress;
  const x = m.problems;
  const errRate = x.aiCalls30 ? x.aiErrors30 / x.aiCalls30 : 0;
  return `
    <div class="screen admin-screen metrics-screen">
      <div class="metrics-head">
        <div>
          <h1>Métricas</h1>
          <p class="hint">Actualizado ${dateTime(m.generatedAt)} · hora de CDMX</p>
        </div>
        <div class="row-actions">
          <label class="metrics-toggle"><input type="checkbox" id="metrics-tests" ${includeTests ? 'checked' : ''}> Incluir cuentas de prueba</label>
          <button class="btn-light" id="metrics-reload">Actualizar</button>
        </div>
      </div>

      <section>
        <h2>¿Están entrenando?</h2>
        <div class="metrics-grid">
          ${tile('Entrenaron esta semana', String(t.thisWeek.people), `<span class="metric-delta">desde el lunes · la semana pasada: ${t.thisWeek.lastWeekPeople}</span>`)}
          ${tile('Sesiones esta semana', String(t.thisWeek.sessions), `<span class="metric-delta">desde el lunes · la semana pasada: ${t.thisWeek.lastWeekSessions}</span>`)}
          ${tile('Entrenaron en 30 días', String(t.active30.value), deltaHtml(t.active30), 'Personas con al menos una sesión en los últimos 30 días')}
          ${tile('Sesiones en 30 días', String(t.sessions30.value), deltaHtml(t.sessions30))}
          ${tile('Horas en 30 días', nf.format(t.hours30.value), deltaHtml(t.hours30))}
          ${tile(`Adherencia (${ADHERENCE_DAYS} días)`, pct(t.adherence), '<span class="metric-delta">entrenos agendados que se hicieron</span>')}
          ${tile('Usuarios', String(t.users), `<span class="metric-delta">Nuevos en 30 días: ${t.newUsers30.value} · en lista de espera: ${t.waitlistPending}</span>`)}
        </div>
        <div class="metrics-charts">
          ${weekBars(m.weeks, 'activeUsers', 'Personas que entrenaron por semana', 'personas')}
          ${weekBars(m.weeks, 'sessions', 'Sesiones por semana', 'sesiones')}
        </div>
      </section>

      <section>
        <h2>¿Llegan y se quedan?</h2>
        <div class="metrics-two">
          <div class="panel">
            <h3>Embudo</h3>
            ${hbars(m.funnel, m.funnel[0].count || undefined)}
          </div>
          ${weekBars(m.weeks, 'newUsers', 'Cuentas nuevas por semana', 'cuentas nuevas')}
        </div>
      </section>

      <section>
        <h2>¿Mejoran como ciclistas?</h2>
        <p class="hint">Personas con 4 sesiones de bici o más: ${p.withData}. Fitness (CTL) contra hace 6 semanas; FTP desde su primera sesión (sin contar el FTP por defecto); eficiencia aeróbica = watts por latido, primeras 3 sesiones contra las últimas 3 (sube = mejor base aeróbica).</p>
        <div class="metrics-grid">
          ${tile('Fitness (CTL) subió', `${p.ctlUp} de ${p.withData}`, `<span class="metric-delta">mediana ${signed(p.ctlMedianChange)} en 6 semanas</span>`)}
          ${tile('FTP subió', `${p.ftpUp} de ${p.withData}`, `<span class="metric-delta">mediana ${signed(p.ftpMedianChangePct === null ? null : Math.round(p.ftpMedianChangePct * 10) / 10, ' %')}</span>`)}
          ${tile('Base aeróbica mejoró', `${p.efUp} de ${p.withData}`, `<span class="metric-delta">eficiencia, mediana ${signed(p.efMedianChangePct, ' %')}</span>`)}
        </div>
      </section>

      <section>
        <h2>¿Cómo usan la app?</h2>
        <div class="metrics-grid">
          ${tile('Mensajes a Piñón (30 días)', String(m.usage.pinonMessages30.value), deltaHtml(m.usage.pinonMessages30))}
          ${tile('Personas que usan Piñón', String(m.usage.pinonUsers30), '<span class="metric-delta">en 30 días</span>')}
          ${tile('Planes activos', String(t.activePlans), `<span class="metric-delta">${m.usage.plansCreated30} creados en 30 días</span>`)}
          ${tile('Evaluaciones semanales', String(m.usage.weeklyEvals30), '<span class="metric-delta">de la IA, en 30 días</span>')}
          ${tile('Strava conectado', String(m.usage.stravaConnected))}
          ${tile('Pagan suscripción', String(t.paying), `<span class="metric-delta">IA: US$${nf.format(m.usage.aiCost30Usd)} en 30 días</span>`)}
        </div>
        <div class="panel">
          <h3>De dónde vienen las sesiones (90 días)</h3>
          ${m.usage.sources.length ? hbars(m.usage.sources) : '<p class="hint">Sin sesiones.</p>'}
        </div>
      </section>

      <section>
        <h2>¿Algo falla?</h2>
        <div class="metrics-grid">
          ${tile('Errores de la IA (30 días)', `${x.aiErrors30}`, `<span class="metric-delta${errRate > 0.05 ? ' down' : ''}">${pct(errRate)} de ${x.aiCalls30} llamadas</span>`)}
          ${tile('Reportes de problemas', String(x.feedbackProblems30), '<span class="metric-delta">«Mandar comentario», 30 días</span>')}
          ${tile('Sesiones sin potencia', String(x.sessionsWithoutPower30), '<span class="metric-delta">en Torq, 30 días: rodillo que no mandó watts</span>')}
          ${tile('En riesgo de irse', String(x.atRisk), '<span class="metric-delta">entrenaban y llevan 10–30 días sin entrenar</span>')}
          ${tile('Planes abandonados', String(x.abandonedPlans30), '<span class="metric-delta">creados en 30 días</span>')}
          ${tile('Cobros con problema', String(x.billingIssues), '<span class="metric-delta">suscripciones pausadas</span>')}
        </div>
        <div class="metrics-two">
          <div class="panel">
            <h3>IA por tipo (30 días)</h3>
            ${
              x.aiErrorsByMode.length
                ? `<table class="legal-table admin-table"><thead><tr><th>Tipo</th><th>Llamadas</th><th>Errores</th></tr></thead><tbody>${x.aiErrorsByMode
                    .map((r) => `<tr><td>${escapeHtml(modeLabel(r.mode))}</td><td class="num">${r.calls}</td><td class="num">${r.errors}</td></tr>`)
                    .join('')}</tbody></table>`
                : '<p class="hint">Sin llamadas.</p>'
            }
            ${
              x.recentAiErrors.length
                ? `<h3>Últimos errores</h3><ul class="metrics-list">${x.recentAiErrors
                    .map((e) => `<li><span class="hint">${dateTime(e.createdAt)} · ${escapeHtml(modeLabel(e.mode))}</span>${escapeHtml(e.error.slice(0, 160))}</li>`)
                    .join('')}</ul>`
                : ''
            }
          </div>
          <div class="panel">
            <h3>Últimos comentarios</h3>
            ${
              x.recentFeedback.length
                ? `<ul class="metrics-list">${x.recentFeedback
                    .map((f) => `<li><span class="hint">${dateTime(f.createdAt)} · ${escapeHtml(f.kind)}${f.screen ? ` · ${escapeHtml(f.screen)}` : ''}</span>${escapeHtml(f.message.slice(0, 240))}</li>`)
                    .join('')}</ul>`
                : '<p class="hint">Nadie ha mandado comentarios en los últimos 90 días.</p>'
            }
          </div>
        </div>
      </section>

      <section>
        <h2>Personas</h2>
        <p class="hint">Sin cuentas de prueba (salvo que marques la casilla). Activo = entrenó en los últimos 10 días. Fitness con su cambio en 6 semanas. Eficiencia = cambio de watts por latido.</p>
        <div class="panel" style="overflow-x:auto">
          <table class="legal-table admin-table metrics-users">
            <thead><tr><th>Persona</th><th>Estado</th><th>Última sesión</th><th>Sesiones 30 d</th><th>Horas 30 d</th><th>Adherencia</th><th>Fitness (CTL)</th><th>FTP</th><th>Eficiencia</th><th>Piñón 30 d</th><th>Plan</th><th>Suscripción</th></tr></thead>
            <tbody>${m.users.map(userRowHtml).join('')}</tbody>
          </table>
        </div>
      </section>
      <div class="metric-tooltip" id="metric-tooltip" role="status" hidden></div>
    </div>`;
}

export function renderAdminMetrics(container: HTMLElement): void {
  if (!appState.billing?.isAdmin) {
    container.innerHTML = '<div class="screen"><h1>Métricas</h1><p class="hint">Esta sección es solo para administradores.</p></div>';
    return;
  }
  let input: MetricsInput | null = null;
  let includeTests = false;
  load();

  function load(): void {
    container.innerHTML = '<div class="screen admin-screen"><h1>Métricas</h1><p class="hint">Cargando…</p></div>';
    void fetchMetricsInput().then((res) => {
      if (!container.isConnected) return;
      if (!res.data) {
        container.querySelector('.hint')!.textContent = 'No se pudieron cargar las métricas. Intenta de nuevo en un momento.';
        console.error('[admin-metrics]', res.error);
        return;
      }
      input = res.data;
      paint();
    });
  }

  function paint(): void {
    if (!input) return;
    container.innerHTML = metricsHtml(computeAdminMetrics(input, { includeTests }), includeTests);
    container.querySelector('#metrics-reload')!.addEventListener('click', load);
    container.querySelector<HTMLInputElement>('#metrics-tests')!.addEventListener('change', (e) => {
      includeTests = (e.target as HTMLInputElement).checked;
      paint();
    });
    const tip = container.querySelector<HTMLElement>('#metric-tooltip')!;
    container.querySelectorAll<SVGGElement>('.metric-bar').forEach((g) => {
      g.addEventListener('mouseenter', () => {
        tip.textContent = g.dataset.tip ?? '';
        tip.hidden = false;
        g.classList.add('hover');
      });
      g.addEventListener('mousemove', (e) => {
        tip.style.left = `${e.clientX + 12}px`;
        tip.style.top = `${e.clientY - 34}px`;
      });
      g.addEventListener('mouseleave', () => {
        tip.hidden = true;
        g.classList.remove('hover');
      });
    });
  }
}
