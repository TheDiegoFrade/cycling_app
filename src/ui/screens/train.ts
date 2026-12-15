import { buildFactoryRules, buildIntervalLimitRules } from '../../core/defaults';
import { powerZone, powerPctToHeightPct, ZONE_NAMES } from '../../core/zones';
import type { Profile, Rule, Sample, Workout } from '../../core/types';
import { Clock } from '../../engine/clock';
import { buildPlan, intervalIndexAt, targetWattsAt } from '../../engine/plan';
import { SessionEngine } from '../../engine/session';
import type { EngineEvent } from '../../engine/session';
import { substitute } from '../../engine/rules-engine';
import { WakeLockGuard } from '../../devices/wake-lock';
import { SensorOnlyTrainer } from '../../devices/sensor-only-trainer';
import { isFreeRide } from '../../core/workout-templates';
import { clearDraft, getDraft, saveDraft } from '../../storage/session-draft';
import { saveSession } from '../../storage/session-store';
import type { SessionRecord } from '../../storage/session-store';
import { pushSessionToCloud } from '../../sync/cloud-sync';
import { ageFromBirthDate, withFtp } from '../../core/coach-profile';
import { localDateKey } from '../../core/day-key';
import { RPE_RAMP, rampHrStop, rampReferenceWatts, rpeRampIntervals, rpeZonesFromRamp } from '../../core/rpe-ramp';
import type { RampStep, RpeZones } from '../../core/rpe-ramp';
import { beeper } from '../audio';
import { navigate } from '../router';
import { appState } from '../state';
import { renderSVG } from 'uqr';
import { isRemoteCode, newRemoteCode, remoteUrl, sameRemoteState, REMOTE_STALE_MS } from '../../core/remote-protocol';
import type { RemoteCommand, RemoteState } from '../../core/remote-protocol';
import { hostRemote, remoteAvailable } from '../../sync/remote';
import type { RemoteLink, RemoteLinkStatus } from '../../sync/remote';
import { canRidePinonSpeak, inZoneLine, isInZone, isRidePinonEnabled, ridePinonHide, ridePinonHtml, ridePinonSay } from '../pinon-ride';

function fmt(totalS: number): string {
  const s = Math.max(0, Math.round(totalS));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r < 10 ? '0' : ''}${r}`;
}

function factoryRulesForSettings(workout: Workout): Rule[] {
  const enabled = appState.settings.factoryRulesEnabled;
  // Rodada libre sin rodillo ni sensor de cadencia: la cadencia siempre es 0,
  // las alertas de cadencia sonarían toda la sesión.
  const trainer = appState.trainer;
  const noCadence = trainer instanceof SensorOnlyTrainer && !trainer.hasCadence;
  return buildFactoryRules(appState.profile, workout).filter((r) => {
    if (noCadence && (r.id === 'factory-cadence-floor' || r.id === 'factory-cadence-ceiling')) return false;
    // sin rodillo no hay potencia medida: «no estás llegando al objetivo» sonaría siempre
    if (trainer instanceof SensorOnlyTrainer && r.id === 'factory-erg-detached') return false;
    if (r.id === 'factory-cadence-floor') return enabled.cadenceFloor;
    if (r.id === 'factory-hr-ceiling') return enabled.hrCeiling;
    if (r.id === 'factory-hr-floor') return enabled.hrFloor;
    if (r.id === 'factory-cadence-ceiling') return enabled.cadenceCeiling;
    if (r.id === 'factory-erg-detached') return enabled.ergDetached;
    return true;
  });
}

type BannerKind = 'info' | 'adjust' | 'danger' | 'pause';

export function renderTrain(container: HTMLElement): (() => void) | void {
  const maybeWorkout = appState.selectedWorkout;
  if (!maybeWorkout) {
    container.innerHTML = `<div class="screen"><p class="hint">Elige un workout en Inicio primero.</p><button id="back">Volver a Inicio</button></div>`;
    container.querySelector('#back')?.addEventListener('click', () => navigate('home'));
    return;
  }
  // nunca se conecta un simulador por su cuenta acá (bug #1 de TORQ_DESIGN.md):
  // si no hay rodillo, se vuelve a Antes de empezar — ahí el único lugar
  // donde se puede elegir explícitamente "modo demo".
  if (!appState.trainer) {
    navigate('prepare');
    return;
  }
  // La rampa por RPE se arma con el peso del atleta (20 W por escalón si
  // pesa menos de 53 kg; si no, 25 W): los watts no dependen del FTP.
  const workout: Workout =
    maybeWorkout.protocol === 'rpe_ramp' ? { ...maybeWorkout, intervals: rpeRampIntervals(appState.profile.ftp, appState.profile.weight_kg) } : maybeWorkout;
  const isDemo = appState.demoSession;

  container.innerHTML = `
    <div class="live">
      <div class="live-zonestrip" id="zoneStrip"></div>
      <div class="live-topbar">
        <span class="live-zonepill" id="zonePill"><i class="live-zonepill-dot"></i><span id="zonePillText">—</span></span>
        <span class="live-blockinfo" id="blockInfo"></span>
        <div class="live-topbar-right">
          <span class="status-dot" id="trainer-dot" title="Rodillo"></span>
          <span class="status-dot" id="hr-dot" title="Banda de pulso"></span>
          <button class="live-remote-chip" id="remoteChip" type="button" title="Control con el celular" hidden>📱</button>
          <span class="live-clock num"><span id="elapsed">00:00</span> / <span id="total">00:00</span></span>
          <div class="live-intensity">
            <button id="bMinus" type="button" aria-label="Bajar intensidad">−</button>
            <span class="live-intensity-value num" id="bias">100%</span>
            <button id="bPlus" type="button" aria-label="Subir intensidad">+</button>
          </div>
          <button class="live-erg-quick" id="erg-quick" type="button" title="Prender/apagar ERG">⚡ ERG</button>
          <button class="live-pause-btn" id="btnMain" type="button">Empezar</button>
          <div class="live-menu-wrap" id="menuWrap">
            <button class="live-menu-btn" id="menuBtn" type="button" aria-label="Más opciones">⋯</button>
            <div class="live-menu" id="menu">
              <button class="live-menu-item" id="menuErg" type="button">ERG: activado</button>
              <button class="live-menu-item" id="menuFtp" type="button">FTP: ${appState.profile.ftp} W</button>
              <button class="live-menu-item" id="menuRules" type="button">Reglas</button>
              <button class="live-menu-item" id="menuLimits" type="button">Límites</button>
              <button class="live-menu-item" id="menuRemote" type="button">📱 Control con el celular</button>
              <div class="live-menu-divider"></div>
              <button class="live-menu-item" id="menuFinish" type="button">Terminar y guardar</button>
              <div class="live-menu-divider"></div>
              <button class="live-menu-item danger live-menu-hold" id="menuDiscard" type="button">
                <span class="live-menu-hold-fill"></span>
                <span class="live-menu-hold-content">
                  <span>Salir sin guardar</span>
                  <span class="live-menu-hold-hint">mantén presionado</span>
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>

      <div class="live-center">
        <div class="live-power-col">
          <div class="live-col-label">Potencia</div>
          <div class="live-power-row">
            <span class="live-power-num num empty" id="pw">—</span><span class="live-unit">W</span>
          </div>
          <div class="live-target-wrap"><span class="live-target-label">objetivo</span> <span class="live-target-num num" id="tgt">—</span> <span class="live-target-unit">W</span></div>
          <div class="live-power-rangebar">
            <div class="band" id="rangeBand"></div>
            <div class="marker" id="rangeMarker"></div>
          </div>
        </div>
        <div class="live-metric" id="cadCard">
          <div class="live-metric-label">Cadencia</div>
          <div class="live-metric-row"><span class="live-metric-num num empty" id="cad">—</span><span class="live-unit">rpm</span></div>
          <div class="live-metric-sub" id="cadSub"></div>
          <div class="live-cad-rangebar" id="cadRange" hidden>
            <div class="band" id="cadBand"></div>
            <div class="marker" id="cadMarker"></div>
          </div>
        </div>
        <div class="live-metric" id="hrCard">
          <div class="live-metric-label">Pulso</div>
          <div class="live-metric-row"><span class="live-metric-num num empty" id="hr">—</span><span class="live-unit">lpm</span></div>
          <div class="live-metric-sub" id="hrSub">sin banda</div>
          <div class="live-hr-zones" id="hrZones" aria-hidden="true">
            <i style="--c:var(--z1)"></i><i style="--c:var(--z2)"></i><i style="--c:var(--z3)"></i><i style="--c:var(--z4)"></i><i style="--c:var(--z5)"></i>
          </div>
        </div>
        <div class="live-message-overlay" id="banner" role="status">
          <span class="live-message-icon" aria-hidden="true"></span>
          <div class="live-message-title" id="bannerTitle"></div>
          <div class="live-message-detail" id="bannerDetail"></div>
        </div>
      </div>

      <div class="live-bottom-row">
        <div class="live-block-col">
          <div class="live-col-label">Quedan del bloque</div>
          <span class="live-timeleft-num num empty" id="ivLeft">—</span>
          <div class="live-block-progress"><div id="ivProg"></div></div>
          <div class="live-next" id="ivNext"></div>
        </div>
        <div class="live-graph">
          <div class="live-graph-legend">
            <span><i style="background:#fff"></i>Potencia</span>
            <span><i style="background:var(--z2)"></i>Cadencia</span>
            <span><i style="background:var(--danger)"></i>Pulso</span>
          </div>
          <div class="live-timeline" id="timeline"></div>
          <canvas id="g"></canvas>
        </div>
      </div>
      ${ridePinonHtml()}
    </div>
    <div class="count" id="count"><div class="ring" id="ring"></div><div class="n num" id="countN">5</div><div class="what" id="countWhat"></div></div>
    <div class="rules" id="rules"><h4>Reglas activas</h4><div id="rulesList"></div></div>
    <div class="rules" id="limits"><h4>Límites de pulso/cadencia</h4><div id="limitsPanel"></div></div>
    <div class="remote-pair" id="remotePair" hidden>
      <div class="remote-pair-card" role="dialog" aria-label="Control con el celular">
        <div class="remote-pair-qr" id="remotePairQr"></div>
        <div class="remote-pair-body">
          <h3>Controla la sesión desde tu celular</h3>
          <p>Escanea el código con la cámara. Desde el celular subes o bajas la dureza, pausas y, en la rampa, contestas tu RPE sin bajarte de la bici.</p>
          <p class="remote-pair-status" id="remotePairStatus">Esperando al celular…</p>
          <div class="remote-pair-actions">
            <button type="button" id="remotePairCopy">Copiar enlace</button>
            <button type="button" class="primary" id="remotePairClose">Listo</button>
          </div>
        </div>
      </div>
    </div>
  `;

  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

  function zoneColor(z: number): string {
    return getComputedStyle(document.documentElement).getPropertyValue(`--z${z}`).trim();
  }

  // se reconstruye completa cada vez que cambia un límite (perfil o bloque)
  // para no tener que llevar un diff a mano — el motor la puede recibir
  // completa en caliente vía engine.updateRules().
  function buildRules(): Rule[] {
    return [...factoryRulesForSettings(workout), ...buildIntervalLimitRules(workout.intervals), ...(workout.rules ?? [])];
  }

  function paintRulesList(): void {
    $('rulesList').innerHTML = buildRules().map((r) => `<div>· <code>${r.level}</code> ${r.message}</div>`).join('') || '<div>Sin reglas activas.</div>';
  }
  paintRulesList();

  const plan = buildPlan(workout.intervals);
  $('total').textContent = fmt(plan.totalDuration);

  // Rodada libre (Workout.mode): sin ERG ni objetivos. Sin rodillo
  // inteligente, el «rodillo» es un SensorOnlyTrainer: no mide potencia y,
  // sin sensor de cadencia, tampoco puede pausarse solo (la cadencia siempre
  // es 0): se arranca y se pausa con el botón.
  const freeRide = isFreeRide(workout);
  const sensorOnly = appState.trainer instanceof SensorOnlyTrainer;
  const noCadence = appState.trainer instanceof SensorOnlyTrainer && !appState.trainer.hasCadence;
  // Cualquier workout hecho «sin rodillo» (Antes de empezar): los watts de
  // cada bloque se muestran como guía, pero no se miden ni se graban.
  const guided = sensorOnly && !freeRide;
  const engine = new SessionEngine({ workout, profile: appState.profile, rules: buildRules(), autoPauseAfterS: noCadence ? Number.POSITIVE_INFINITY : 5 });
  const clock = new Clock();
  const wakeLock = new WakeLockGuard();

  // el rodillo ya está garantizado (ver guard arriba); la banda de pulso es
  // opcional — sin ella, el pulso se graba en 0 (igual que un sensor que se
  // cae a mitad de sesión), nunca se inventa uno simulado.
  const trainer = appState.trainer!;
  const hr = appState.hr;
  if (trainer.state === 'disconnected') trainer.connect();
  $('trainer-dot').className = `status-dot ${trainer.state}`;
  $('hr-dot').className = `status-dot ${hr?.state ?? 'disconnected'}`;
  const unsubTrainerState = trainer.onStateChange((s) => ($('trainer-dot').className = `status-dot ${s}`));
  const unsubHrState = hr?.onStateChange((s) => ($('hr-dot').className = `status-dot ${s}`));

  const SENSOR_STALE_MS = 4000;
  let latestPower = 0;
  let latestCadence = 0;
  let latestHr = 0;
  let lastPowerReadingAt = performance.now();
  let lastHrReadingAt = performance.now() - SENSOR_STALE_MS - 1; // sin banda, "stale" desde el inicio
  const unsubTrainerReading = trainer.onReading((r) => {
    latestPower = r.power;
    latestCadence = r.cadence;
    lastPowerReadingAt = performance.now();
  });
  const unsubHrReading = hr?.onReading((v) => {
    latestHr = v;
    lastHrReadingAt = performance.now();
  });
  // ── Rampa por RPE (método de Joe, core/rpe-ramp.ts) ──────────────────
  // Al final de cada escalón pregunta el RPE y se detiene en 8+. Quien no
  // sabe usar el RPE la hace por pulso: se detiene al 80 % de (220 − edad).
  const rampMode = workout.protocol === 'rpe_ramp';
  const rampAge = ageFromBirthDate(appState.profile.birth_date);
  const rampByHr = rampMode && appState.profile.intake?.rpeLiteracy === 'no' && rampAge !== null;
  const rampHrLimit = rampByHr ? rampHrStop(rampAge!) : null;
  const rampSteps: RampStep[] = [];
  let rampDone: RpeZones | null = null;
  let rampAskingFor: number | null = null; // índice del escalón cuyo RPE se está preguntando

  // RR de la banda (si los manda), solo mientras corre la sesión: en pausa
  // el reloj de la sesión no avanza y quedarían todos en el mismo segundo.
  const rr: NonNullable<SessionRecord['rr']> = { t: [], ms: [] };
  const unsubRr = hr?.onRr?.((values) => {
    if (engine.currentState !== 'running') return;
    for (const ms of values) {
      rr.t.push(lastElapsedS);
      rr.ms.push(ms);
    }
  });

  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let autoStartTimer: ReturnType<typeof setInterval> | null = null;
  let autoStartStreak = 0;
  const AUTO_START_PEDAL_S = 3;
  let bannerTimer: ReturnType<typeof setTimeout> | null = null;
  let compactTimer: ReturnType<typeof setTimeout> | null = null;
  /** Regla cuyo aviso de ajuste/peligro está en pantalla ahora (null si el
   * banner muestra otra cosa) — para quitarlo en cuanto se corrige y para
   * refrescar su detalle («72 rpm») con el valor en vivo. */
  let bannerRule: Rule | null = null;
  const firedMotivation = new Set<string>();
  let pinonSpokeAt: number | null = null;
  let inZoneStreakS = 0;
  let cdShown = -1;
  let currentIndex0 = 0;
  // Un bloque 'free' es autodosificado (el bloque máximo de un test de 20
  // min, intervalos por RPE): el atleta regula su potencia, así que el
  // rodillo no se queda en ERG aunque el atleta lo tenga prendido. Antes el
  // ERG global mantenía el objetivo del bloque y el "test" medía solo que
  // aguantaba esa potencia. Salvo los que en Antes de empezar marcó con ERG:
  // esos siguen su % con el FTP del perfil.
  const ergFreeBlocks = new Set(appState.ergFreeBlocks);
  const isSelfPaced = (): boolean => workout.intervals[currentIndex0]?.type === 'free' && !ergFreeBlocks.has(currentIndex0);
  let ergReleasedForFree = false;
  /** ¿El rodillo está siguiendo watts ahora mismo? Con ERG prendido pero en
   * un bloque libre (test de 20 min, 40:20s), no: ahí +/- y el control del
   * celular tienen que mover la pendiente o la resistencia, no la intensidad
   * — si no, sin cassette no había cómo cambiar la dureza a mitad del test. */
  const ergFollowing = (): boolean => ergEnabled && !ergReleasedForFree;
  let currentTimeLeft = workout.intervals[0]?.duration_s ?? 0;
  // Las sesiones por sensación del coach arrancan sin ERG (ver Workout.erg).
  // Sin rodillo el «ERG» solo decide qué muestra la pantalla: con guía, los
  // watts del bloque (y +/- los ajustan); nadie los manda a un rodillo.
  let ergEnabled = guided ? true : workout.erg !== 'off';
  let lastTargetWatts = 0;

  const history: Sample[] = [];
  const alerts: SessionRecord['alerts'] = [];
  const intensityChanges: SessionRecord['intensityChanges'] = [];
  let startedAt = new Date();
  let sessionId: string = crypto.randomUUID();
  let lastElapsedS = 0;
  let sessionFinished = false;

  /** Líneas de potencia/cadencia/pulso avanzando en vivo — igual que antes
   * del rediseño, el usuario prefiere verlas mientras entrena. */
  function draw(): void {
    const canvas = $<HTMLCanvasElement>('g');
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    const g = canvas.getContext('2d');
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const w = rect.width;
    const h = rect.height;
    const pad = 10;
    g.clearRect(0, 0, w, h);
    const X = (t: number) => pad + (t / plan.totalDuration) * (w - 2 * pad);

    if (history.length > 1) {
      const line = (key: 'cadence' | 'hr', min: number, max: number, color: string, lw: number) => {
        g.beginPath();
        g.strokeStyle = color;
        g.lineWidth = lw;
        g.lineJoin = 'round';
        history.forEach((p, j) => {
          const x = X(p.t);
          const y = h - pad - ((p[key] - min) / (max - min)) * (h - 2 * pad);
          j ? g.lineTo(x, y) : g.moveTo(x, y);
        });
        g.stroke();
      };
      // potencia: mismo eje que las barras (altura por zona), no un rango
      // lineal de watts — pero interpolado de forma continua entre los
      // mismos puntos de corte que usan las zonas (ver ZONE_HEIGHT_PCT), no
      // "saltada" a un escalón fijo por zona — eso se veía como una línea
      // recta y plana, nada parecido al ruido real de la potencia. Sin el
      // pad vertical que sí llevan cadencia/pulso, para que 100% de la
      // escala toque el borde superior igual que una barra al 100%.
      const powerPath = new Path2D();
      history.forEach((p, j) => {
        const x = X(p.t);
        const powerPct = appState.profile.ftp > 0 ? (p.power / appState.profile.ftp) * 100 : 0;
        const heightPct = powerPctToHeightPct(powerPct);
        const y = h - (heightPct / 100) * h;
        j ? powerPath.lineTo(x, y) : powerPath.moveTo(x, y);
      });
      // la línea queda justo sobre el color de zona de la barra, que puede
      // ser gris, verde, azul... — un halo oscuro detrás asegura que se vea
      // sin importar contra qué color caiga encima.
      g.lineJoin = 'round';
      g.strokeStyle = 'rgba(0,0,0,.55)';
      g.lineWidth = 4;
      g.stroke(powerPath);
      g.strokeStyle = '#fff';
      g.lineWidth = 2;
      g.stroke(powerPath);
      const dangerColor = getComputedStyle(document.documentElement).getPropertyValue('--danger').trim();
      line('cadence', 60, 110, zoneColor(2), 2);
      line('hr', 80, 190, dangerColor, 2);
    }
  }

  const MOTIVATION = {
    blockHalfway: ['Vas a la mitad de este bloque — no aflojes.', 'Mitad del bloque, todo bien hasta aquí.'],
    blockLeft5: ['Quedan 5 minutos de este bloque, ¡tú puedes!', 'Faltan 5 del bloque — aguanta ahí.'],
    blockLeft1: ['Último minuto del bloque, dale con todo.', '1 minuto y cambias de bloque.'],
    sessionFirst10: ['Primeros 10 minutos — ¡vas muy bien!', 'Ya llevas 10 min, buen arranque.'],
    sessionLeft10: ['Te faltan 10 minutos, ya lo tienes.', 'Últimos 10 — no te sueltes.'],
    sessionLeft5: ['5 minutos más y terminas.', 'Ya casi — 5 min para el final.'],
    sessionLeft1: ['Último minuto de todo el entrenamiento, ¡dale!', '1 minuto — termínalo fuerte.'],
  } as const;

  function pick(msgs: readonly string[]): string {
    return msgs[Math.floor(Math.random() * msgs.length)];
  }

  /** Si hay una alerta de ajuste/peligro activa ahora mismo (leído del propio
   * banner en pantalla, no de una bandera aparte que se puede desincronizar
   * si el motor descarta un evento 'recover' por competir con otra regla en
   * el mismo tick — ver RuleEngine.evaluateTick). */
  function hasActiveAlert(): boolean {
    const banner = $('banner');
    return banner.classList.contains('on') && (banner.classList.contains('live-message-adjust') || banner.classList.contains('live-message-danger'));
  }

  /** Mensajes de ánimo durante el entrenamiento — por hitos de tiempo del
   * bloque actual y de la sesión completa, cada uno una sola vez. Nunca
   * compite con una alerta real en curso ni se queda pegado: usa el mismo
   * banner de 'comment', breve y se quita solo. */
  function maybeMotivate(): void {
    if (hasActiveAlert()) return;
    const iv = workout.intervals[currentIndex0];
    if (!iv) return;

    // Con Piñón al rodar encendido los ánimos salen en su esquina (no tapan
    // potencia ni tiempo) y nunca más seguido que RIDE_MIN_GAP_S; apagado,
    // salen en el banner como antes.
    const pinonOn = isRidePinonEnabled();
    if (pinonOn && !canRidePinonSpeak(lastElapsedS, pinonSpokeAt, false, true)) return;
    const fire = (key: string, title: string, detail = '', cheer = false): true => {
      firedMotivation.add(key);
      if (pinonOn) {
        pinonSpokeAt = lastElapsedS;
        ridePinonSay(title, detail, cheer);
      } else {
        showBanner('info', title, detail, 3200);
      }
      return true;
    };

    // "<=" / ">=" (cruzó el umbral), no "===" (exacto): un tick perdido
    // (pestaña en segundo plano, pausa/reanudación, retomar un borrador)
    // salta el segundo exacto y el hito no disparaba nunca — con el cruce
    // dispara en el primer tick posterior, sin importar si se saltó alguno.
    const blockKey = (suffix: string) => `b${currentIndex0}-${suffix}`;
    const blockHalf = Math.round(iv.duration_s / 2);
    if (iv.duration_s > 120 && currentTimeLeft <= blockHalf && !firedMotivation.has(blockKey('half'))) {
      fire(blockKey('half'), pick(MOTIVATION.blockHalfway));
      return;
    }
    if (iv.duration_s > 360 && currentTimeLeft <= 300 && !firedMotivation.has(blockKey('left5'))) {
      fire(blockKey('left5'), pick(MOTIVATION.blockLeft5));
      return;
    }
    if (iv.duration_s > 90 && currentTimeLeft <= 60 && !firedMotivation.has(blockKey('left1'))) {
      fire(blockKey('left1'), pick(MOTIVATION.blockLeft1));
      return;
    }

    const totalLeft = Math.round(plan.totalDuration - lastElapsedS);
    const sessionHalf = Math.round(plan.totalDuration / 2);
    if (plan.totalDuration > 1200 && lastElapsedS >= 600 && !firedMotivation.has('s-first10')) {
      fire('s-first10', pick(MOTIVATION.sessionFirst10));
      return;
    }
    if (plan.totalDuration > 1800 && lastElapsedS >= sessionHalf && !firedMotivation.has('s-half')) {
      const avgPower = Math.round(history.reduce((s, p) => s + p.power, 0) / history.length);
      const avgCadence = Math.round(history.reduce((s, p) => s + p.cadence, 0) / history.length);
      fire('s-half', 'Vas a la mitad del entrenamiento', `Promedio hasta aquí: ${avgPower} W · ${avgCadence} rpm`, true);
      return;
    }
    if (plan.totalDuration > 1200 && totalLeft <= 600 && !firedMotivation.has('s-left10')) {
      fire('s-left10', pick(MOTIVATION.sessionLeft10));
      return;
    }
    // duración mínima > el propio umbral: si no, con "<=" dispara ya en el
    // primer tick de un workout corto ("5 min más" cuando en realidad dura 2).
    if (plan.totalDuration > 300 && totalLeft <= 300 && !firedMotivation.has('s-left5')) {
      fire('s-left5', pick(MOTIVATION.sessionLeft5));
      return;
    }
    if (plan.totalDuration > 60 && totalLeft <= 60 && !firedMotivation.has('s-left1')) {
      fire('s-left1', pick(MOTIVATION.sessionLeft1), '', true);
      return;
    }

    // rato largo bien en zona (solo con Piñón: es su forma de notar que vas bien)
    if (pinonOn) {
      const line = inZoneLine(inZoneStreakS, Math.floor(lastElapsedS / 60));
      if (line) {
        inZoneStreakS = 0; // vuelve a contar: lo dice otra vez si sigues igual
        fire(`z-${lastElapsedS}`, line);
      }
    }
  }

  // "Continuar entrenamiento" desde Inicio: retoma un borrador en vez de
  // arrancar de 0. Se consume una sola vez (si esta pantalla se desmonta sin
  // llegar a pedalear, el borrador original sigue intacto en disco).
  let resumeAtS = 0;
  const resumeDraftId = appState.resumeDraftId;
  appState.resumeDraftId = null;
  if (resumeDraftId) {
    void getDraft(resumeDraftId).then((draft) => {
      if (!draft || draft.workoutId !== workout.id || draft.samples.length === 0) return;
      sessionId = draft.id;
      startedAt = new Date(draft.startedAt);
      history.push(...draft.samples);
      alerts.push(...draft.alerts);
      intensityChanges.push(...draft.intensityChanges);
      if (draft.rr) {
        rr.t.push(...draft.rr.t);
        rr.ms.push(...draft.rr.ms);
      }
      resumeAtS = draft.samples[draft.samples.length - 1].t + 1;
      currentIndex0 = intervalIndexAt(plan, resumeAtS);
      currentTimeLeft = workout.intervals[currentIndex0].duration_s - (resumeAtS - plan.segStart[currentIndex0]);
      $('elapsed').textContent = fmt(resumeAtS);
      paintBlockHeader();
      paintTimeline();
      paintLimitsPanel();
    });
  }

  // autosave: si la pestaña se cierra sola (el navegador la descarta por
  // memoria, se cae, etc.) esto es lo único que sobrevive — sin esto se
  // pierde el entrenamiento completo en vez de, como mucho, unos segundos.
  const DRAFT_SAVE_EVERY_TICKS = 5;
  let ticksSinceDraftSave = 0;
  function flushDraft(): void {
    // modo demo: "no se graba" tiene que ser cierto también para el
    // borrador — si no, Inicio ofrece "recuperar" una sesión demo que en
    // realidad nunca se quiso guardar.
    if (isDemo) return;
    void saveDraft({
      id: sessionId,
      workoutId: workout.id,
      workoutName: workout.name,
      startedAt: startedAt.toISOString(),
      ftp: appState.profile.ftp,
      samples: history,
      alerts,
      intensityChanges,
      ...(rr.ms.length ? { rr } : {}),
    });
  }
  function onVisibilityChange(): void {
    if (document.visibilityState === 'hidden' && !sessionFinished && history.length > 0) flushDraft();
  }
  document.addEventListener('visibilitychange', onVisibilityChange);

  type LimitField = 'hr_min' | 'hr_ceiling' | 'cadence_min' | 'cadence_max';
  const LIMIT_ROWS: { label: string; blockKey: LimitField; globalKey: keyof Profile }[] = [
    { label: 'Pulso mín', blockKey: 'hr_min', globalKey: 'hr_min' },
    { label: 'Pulso techo', blockKey: 'hr_ceiling', globalKey: 'hr_ceiling' },
    { label: 'Cadencia mín', blockKey: 'cadence_min', globalKey: 'cadence_floor' },
    { label: 'Cadencia máx', blockKey: 'cadence_max', globalKey: 'cadence_max' },
  ];

  /** Reconstruye y aplica las reglas sin reiniciar la sesión — se llama tras
   * cualquier edición en vivo de límites (bloque o global). */
  function applyLiveRules(): void {
    engine.updateRules(buildRules());
    paintRulesList();
  }

  function paintLimitsPanel(): void {
    const iv = workout.intervals[currentIndex0];
    $('limitsPanel').innerHTML = `
      <div>Bloque actual: <b>${iv?.name ?? '—'}</b></div>
      <div class="grid-form" style="margin-top:8px">
        ${LIMIT_ROWS.map(
          (r) =>
            `<label>${r.label} (bloque)<input type="number" data-limit-block="${r.blockKey}" value="${iv?.[r.blockKey] ?? ''}" placeholder="sin límite"></label>`,
        ).join('')}
      </div>
      <div style="margin-top:12px">Global (perfil) — aplica donde el bloque no define lo suyo</div>
      <div class="grid-form" style="margin-top:8px">
        ${LIMIT_ROWS.map(
          (r) => `<label>${r.label} (global)<input type="number" data-limit-global="${r.globalKey}" value="${appState.profile[r.globalKey]}"></label>`,
        ).join('')}
      </div>
    `;
    $('limitsPanel').querySelectorAll<HTMLInputElement>('[data-limit-block]').forEach((input) => {
      input.addEventListener('change', () => {
        const key = input.dataset.limitBlock as LimitField;
        const target = workout.intervals[currentIndex0];
        const raw = input.value.trim();
        if (raw === '') {
          delete target[key];
        } else {
          const v = Number(raw);
          if (Number.isFinite(v) && v > 0) target[key] = v;
        }
        applyLiveRules();
      });
    });
    $('limitsPanel').querySelectorAll<HTMLInputElement>('[data-limit-global]').forEach((input) => {
      input.addEventListener('change', () => {
        const key = input.dataset.limitGlobal as keyof Profile;
        const v = Number(input.value);
        if (Number.isFinite(v)) {
          appState.profile = { ...appState.profile, [key]: v };
          appState.persistProfile();
          engine.updateProfile(appState.profile);
          applyLiveRules();
        }
      });
    });
  }
  paintLimitsPanel();
  paintCadence(0); // el rango se ve desde antes de empezar, no «sin rango»

  /** Cabecera de zona + info de bloque — solo cambia al empezar un bloque
   * nuevo, no en cada tick. */
  function paintBlockHeader(): void {
    const iv = workout.intervals[currentIndex0];
    if (!iv) return;
    const z = powerZone(iv.power_pct);
    const color = zoneColor(z);
    $('zonePillText').textContent = `Z${z} · ${ZONE_NAMES[z]}`;
    $('zoneStrip').style.background = color;
    // el resto de la pantalla (píldora, brillo de fondo, tarjetas) toma la
    // zona del bloque de esta variable
    container.querySelector<HTMLElement>('.live')?.style.setProperty('--zone', color);
    $('blockInfo').textContent = `Bloque ${currentIndex0 + 1} de ${workout.intervals.length} · ${iv.name}`;
  }

  /** Línea de tiempo del workout completo por zonas — hecho atenuado, bloque
   * actual al 100% con contorno, pendiente muy tenue. Ver TORQ_DESIGN.md.
   * El ancho de cada barra es proporcional a su duración (flex-grow), no
   * uno por uno igual — así coincide con el eje de tiempo de `draw()`, que
   * dibuja las líneas de potencia/cadencia/pulso encima en el mismo panel. */
  function paintTimeline(): void {
    $('timeline').innerHTML = workout.intervals
      .map((iv, i) => {
        const z = powerZone(iv.power_pct);
        // antes 0.45/0.18 — con zonas bajas (Z1 gris, Z2 azul) a esa opacidad
        // contra el fondo oscuro el color prácticamente no se notaba.
        const opacity = i < currentIndex0 ? 0.6 : i === currentIndex0 ? 1 : 0.35;
        const outline = i === currentIndex0 ? 'outline:2px solid var(--text);outline-offset:2px;' : '';
        return `<div class="live-timeline-bar" style="flex-grow:${iv.duration_s};height:${powerPctToHeightPct(iv.power_pct)}%;background:${zoneColor(z)};opacity:${opacity};${outline}"></div>`;
      })
      .join('');
  }

  /** Banda de rango alrededor del objetivo con el marcador de potencia
   * actual — puramente visual (no dispara ninguna regla), ±8% del objetivo. */
  function paintRangeBar(power: number, target: number, color: string): void {
    const band = $('rangeBand');
    const marker = $('rangeMarker');
    if (target <= 0) {
      band.style.width = '0';
      marker.style.left = '0';
      return;
    }
    const domainMax = target * 1.5;
    const pct = (v: number) => Math.max(0, Math.min(100, (v / domainMax) * 100));
    const lowPct = pct(target * 0.92);
    const highPct = pct(target * 1.08);
    band.style.left = `${lowPct}%`;
    band.style.width = `${highPct - lowPct}%`;
    band.style.background = color;
    band.style.opacity = '0.35';
    marker.style.left = `${pct(power)}%`;
    marker.style.background = color;
  }

  function showBanner(kind: BannerKind, title: string, detail: string, holdMs: number | null): void {
    if (bannerTimer) {
      clearTimeout(bannerTimer);
      bannerTimer = null;
    }
    if (compactTimer) {
      clearTimeout(compactTimer);
      compactTimer = null;
    }
    bannerRule = null; // quien muestra una alerta de regla la vuelve a fijar
    if (kind !== 'info') ridePinonHide(); // una alerta real o la pausa mandan
    $('banner').className = `live-message-overlay live-message-${kind} on`;
    $('bannerTitle').textContent = title;
    $('bannerDetail').textContent = detail;
    if (holdMs !== null) {
      bannerTimer = setTimeout(clearBanner, holdMs);
    } else if (kind === 'danger' || kind === 'adjust') {
      // sin tiempo fijo (sigue sin corregirse) — tras unos segundos se achica
      // a una franja delgada arriba en vez de tapar potencia y tiempo
      // restante todo el bloque; la urgencia inicial ya se vio (bug: se
      // quedaba tapando la pantalla entera mientras el problema seguía).
      compactTimer = setTimeout(() => $('banner').classList.add('compact'), 3500);
    }
  }

  function clearBanner(): void {
    if (bannerTimer) {
      clearTimeout(bannerTimer);
      bannerTimer = null;
    }
    if (compactTimer) {
      clearTimeout(compactTimer);
      compactTimer = null;
    }
    $('banner').classList.remove('on', 'compact');
    bannerRule = null;
  }

  /** Rango de cadencia vigente en el bloque actual: el del bloque si lo
   * trae; si no, el global del perfil — el bloque siempre gana, igual que en
   * las reglas. El global se muestra aunque su alerta esté apagada (antes no
   * salía la cadencia máxima, que viene apagada de fábrica): la barra es
   * solo una guía visual; que suene o no lo decide el interruptor del perfil.
   * cadence_max 999 (o más) es el «sin máximo» por defecto del perfil. */
  function cadenceRange(): { min?: number; max?: number } {
    const iv = workout.intervals[currentIndex0];
    const { cadence_floor: floor, cadence_max: ceil } = appState.profile;
    return {
      min: iv?.cadence_min ?? (floor > 0 ? floor : undefined),
      max: iv?.cadence_max ?? (ceil > 0 && ceil < 999 ? ceil : undefined),
    };
  }

  /** Cadencia en vivo contra su rango objetivo — misma idea que la barra de
   * potencia: banda = rango permitido, marcador = cadencia actual (verde
   * dentro, rojo fuera). Puramente visual, no dispara reglas. */
  function paintCadence(cad: number): void {
    const { min, max } = cadenceRange();
    const sub = noCadence ? 'sin sensor' : min !== undefined && max !== undefined ? `rango ${min}–${max} rpm` : min !== undefined ? `mínimo ${min} rpm` : max !== undefined ? `máximo ${max} rpm` : 'sin rango';
    $('cadSub').textContent = sub;
    const bar = $('cadRange');
    const cadEl = $('cad');
    const card = $('cadCard');
    if (noCadence || (min === undefined && max === undefined)) {
      bar.hidden = true;
      cadEl.style.color = '';
      card.classList.remove('in-range', 'out-range');
      return;
    }
    bar.hidden = false;
    const lo = min ?? Math.max(0, (max ?? 90) - 30);
    const hi = max ?? lo + 30;
    // dominio con margen a ambos lados del rango para ver hacia dónde te sales
    const pad = Math.max(15, (hi - lo) * 0.6);
    const dMin = Math.max(0, lo - pad);
    const dMax = hi + pad;
    const pct = (v: number) => Math.max(0, Math.min(100, ((v - dMin) / (dMax - dMin)) * 100));
    const band = $('cadBand');
    band.style.left = `${min !== undefined ? pct(min) : 0}%`;
    band.style.width = `${(max !== undefined ? pct(max) : 100) - (min !== undefined ? pct(min) : 0)}%`;
    const out = cad > 0 && ((min !== undefined && cad < min) || (max !== undefined && cad > max));
    const color = cad <= 0 ? 'var(--text-muted)' : out ? 'var(--danger)' : 'var(--success)';
    const marker = $('cadMarker');
    marker.style.left = `${pct(cad)}%`;
    marker.style.background = color;
    cadEl.style.color = cad > 0 ? color : '';
    card.classList.toggle('in-range', cad > 0 && !out);
    card.classList.toggle('out-range', out);
  }

  // ── Rampa por RPE: panel, registro de escalones y paro ──────────────
  if (rampMode) {
    container.querySelector('.live')?.insertAdjacentHTML(
      'beforeend',
      `<div class="ramp-rpe" id="rampRpe">
        <div class="ramp-rpe-q" id="rampRpeQ" hidden>
          <div class="ramp-rpe-title" id="rampRpeTitle"></div>
          <div class="ramp-rpe-scale">${Array.from({ length: 10 }, (_, i) => `<button type="button" class="ramp-rpe-btn" data-rpe="${i + 1}">${i + 1}</button>`).join('')}</div>
          <div class="ramp-rpe-hint">3-4 platicas · 6-7 frases cortas · 8-9 pocas palabras · 10 no puedes más</div>
        </div>
        <div class="ramp-rpe-foot">
          <span id="rampRpeInfo">${rampByHr ? `Rampa por pulso: se detiene en ${rampHrLimit} lpm` : 'Rampa: al final de cada escalón te pregunto qué tan duro fue'}</span>
          ${rampByHr ? '' : '<button type="button" class="ramp-rpe-stop" id="rampStop">Llegué a 8+ · terminar</button>'}
        </div>
      </div>`,
    );
    $('rampRpe').addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-rpe]');
      if (btn && rampAskingFor !== null) {
        answerRampRpe(Number(btn.dataset.rpe));
        return;
      }
      if ((e.target as HTMLElement).closest('#rampStop')) rampStopNow();
    });
  }

  /** Respuesta al «¿qué tan duro fue?» del escalón (desde la pantalla, el
   * teclado o el celular). */
  function answerRampRpe(rpe: number): void {
    if (rampAskingFor === null || rampDone) return;
    recordRampStep(rampAskingFor).rpe = rpe;
    rampAskingFor = null;
    $('rampRpeQ').hidden = true;
    beeper.play('tick');
    if (rpe >= RPE_RAMP.stopRpe) stopRamp('rpe');
    pushRemote();
  }

  /** «Llegué a 8+» a mitad del escalón: ese escalón ya es 8+. */
  function rampStopNow(): void {
    if (!rampMode || rampByHr || rampDone) return;
    recordRampStep(currentIndex0).rpe = Math.max(RPE_RAMP.stopRpe, recordRampStep(currentIndex0).rpe ?? 0);
    stopRamp('rpe');
  }

  /** Pulso promedio de los últimos 30 s de un escalón. */
  function rampStepHr(idx: number): number | null {
    const hrs = history.filter((s) => s.interval_index === idx && s.hr > 0).slice(-30).map((s) => s.hr);
    return hrs.length ? Math.round(hrs.reduce((a, b) => a + b, 0) / hrs.length) : null;
  }

  function recordRampStep(idx: number): RampStep {
    if (!rampSteps[idx]) rampSteps[idx] = { watts: workout.intervals[idx]?.watts ?? 0, rpe: null, hr: rampStepHr(idx) };
    return rampSteps[idx];
  }

  function askRampRpe(idx: number): void {
    rampAskingFor = idx;
    $('rampRpeTitle').textContent = `¿Qué tan duro fue el escalón de ${workout.intervals[idx]?.watts ?? ''} W?`;
    $('rampRpeQ').hidden = false;
    beeper.play('chime');
    pushRemote();
  }

  /** Cierra la rampa: zonas al perfil (y la referencia interna) y termina. */
  function stopRamp(stoppedBy: RpeZones['stoppedBy']): void {
    if (rampDone) return;
    for (let i = 0; i <= currentIndex0; i++) recordRampStep(i);
    const zones = rpeZonesFromRamp(rampSteps.filter(Boolean), stoppedBy, localDateKey(new Date()));
    rampDone = zones;
    let profile: Profile = { ...appState.profile, rpeZones: zones };
    const ref = rampReferenceWatts(zones);
    if (ref) profile = withFtp(profile, ref, 'test_rpe_ramp');
    appState.profile = profile;
    void appState.persistProfile();
    if (!sessionFinished && stoppedBy !== 'manual') void finish();
  }

  function rampSummary(z: RpeZones): string {
    const r = (x: [number, number] | null) => (x ? (x[0] === x[1] ? `${x[0]} W` : `${x[0]}-${x[1]} W`) : '—');
    if (z.flagLowCapacity) return 'Rampa: no pasó del primer escalón (50 W). Algo no anda bien: platícalo con tu médico antes de seguir.';
    if (z.method === 'hr') return `Rampa por pulso: llegaste a ${z.steps.at(-1)?.watts ?? '—'} W al ${Math.round(RPE_RAMP.hrStopPct * 100)} % de tu pulso máximo estimado.`;
    return `Rampa por RPE · Fondo ${r(z.endurance)} · Umbral ${r(z.threshold)} · VO2 ${r(z.vo2)}`;
  }

  function handleEvent(event: EngineEvent): void {
    switch (event.type) {
      case 'tick': {
        lastElapsedS = event.t;
        currentIndex0 = event.sample.interval_index;
        currentTimeLeft = event.metrics.time_left_interval ?? 0;
        history.push(event.sample);
        $('elapsed').textContent = fmt(event.t);

        const pwEl = $('pw');
        pwEl.textContent = sensorOnly ? '—' : String(event.sample.power);
        pwEl.classList.toggle('empty', sensorOnly);
        const z = powerZone(workout.intervals[currentIndex0]?.power_pct ?? 0);
        const zColor = zoneColor(z);
        $('tgt').textContent = String(event.sample.target);
        $('tgt').style.color = zColor;
        paintRangeBar(event.sample.power, event.sample.target, zColor);
        inZoneStreakS = !isSelfPaced() && isInZone(event.sample.power, event.sample.target) ? inZoneStreakS + 1 : 0;

        // promedio móvil de 10 s, no la lectura instantánea: el sensor de
        // cadencia tiene picos falsos (p.ej. "40" pedaleando estable a 70)
        // que con el número crudo se ven como si la cadencia se hubiera
        // caído de verdad.
        const cadEl = $('cad');
        cadEl.textContent = noCadence ? '—' : String(Math.round(event.metrics.cadence_10s ?? event.sample.cadence));
        cadEl.classList.toggle('empty', noCadence);
        paintCadence(noCadence ? 0 : Math.round(event.metrics.cadence_10s ?? event.sample.cadence));

        // Aviso de regla en pantalla: se quita en cuanto vuelves al rango
        // (antes se quedaba pegado minutos porque las reglas de cadencia no
        // traen mensaje de recuperación) y, mientras sigue, su detalle se
        // actualiza con el valor en vivo para saber si ya vas corrigiendo.
        if (bannerRule) {
          if (!engine.isRuleActive(bannerRule.id) || !hasActiveAlert()) {
            if (hasActiveAlert()) clearBanner();
            bannerRule = null;
          } else if (bannerRule.detail !== undefined) {
            const v = event.metrics[bannerRule.when.metric];
            if (v !== undefined) $('bannerDetail').textContent = substitute(bannerRule.detail, bannerRule.when.metric, v);
          }
        }

        const hrEl = $('hr');
        // sin pulso (sin banda, o se cayó) se ve «—», no un 0 que parece lectura
        const noHr = event.sample.hr <= 0;
        hrEl.textContent = noHr ? '—' : String(event.sample.hr);
        hrEl.classList.toggle('empty', noHr);
        const hrPct = event.metrics.hr_pct_max ?? 0;
        const hz = hrPct < 60 ? 1 : hrPct < 70 ? 2 : hrPct < 80 ? 3 : hrPct < 90 ? 4 : 5;
        $('hrSub').innerHTML = noHr ? 'sin banda' : `<b style="color:${zoneColor(hz)}">Zona ${hz}</b> · ${Math.round(hrPct)}% de tu máximo`;
        $('hrZones').querySelectorAll('i').forEach((seg, i) => seg.classList.toggle('on', !noHr && i + 1 === hz));

        const ivLeftEl = $('ivLeft');
        ivLeftEl.textContent = fmt(currentTimeLeft);
        ivLeftEl.classList.remove('empty');
        const ivDur = workout.intervals[currentIndex0]?.duration_s ?? 0;
        $('ivProg').style.width = ivDur > 0 ? `${Math.max(0, Math.min(100, (1 - currentTimeLeft / ivDur) * 100))}%` : '0';
        const next = workout.intervals[currentIndex0 + 1];
        if (next) {
          const nextTargetWatts = targetWattsAt(plan, plan.segStart[currentIndex0 + 1], appState.profile.ftp, engine.intensityPct / 100);
          $('ivNext').innerHTML = `Sigue: <b>${next.name}</b> · ${nextTargetWatts} W`;
        } else {
          $('ivNext').textContent = 'Sigue: fin del workout';
        }

        lastTargetWatts = event.sample.target;
        if (ergEnabled && !isSelfPaced()) {
          trainer.setTarget(lastTargetWatts); // también re-engancha el ERG al salir de un bloque libre
          if (ergReleasedForFree) {
            ergReleasedForFree = false;
            paintIntensityValue();
          }
        } else if (ergEnabled && !ergReleasedForFree) {
          applyFreeMode();
          ergReleasedForFree = true;
          paintResistance();
        }
        if (rampByHr && !rampDone && rampHrLimit !== null && latestHr >= rampHrLimit) stopRamp('hr');
        draw();
        maybeMotivate();
        ticksSinceDraftSave++;
        if (ticksSinceDraftSave >= DRAFT_SAVE_EVERY_TICKS) {
          ticksSinceDraftSave = 0;
          flushDraft();
        }
        return;
      }
      case 'block-start': {
        $('count').classList.remove('on');
        cdShown = -1;
        beeper.play('go');
        // el evento 'tick' que actualiza currentIndex0 llega justo después de
        // este en el mismo lote — se adelanta acá para que la cabecera y el
        // panel de límites muestren el bloque nuevo desde ya, no el anterior.
        currentIndex0 = event.index1 - 1;
        paintBlockHeader();
        paintTimeline();
        paintLimitsPanel();
        if (rampMode && !rampDone && event.index1 > 1) {
          recordRampStep(event.index1 - 2);
          if (!rampByHr) askRampRpe(event.index1 - 2);
        }
        pushRemote();
        if (freeRide) {
          // el aviso de la rodada libre ya salió al abrir la sesión
        } else if (guided) {
          showBanner('info', event.interval.name, event.interval.type === 'free' ? 'Por sensación: tú regulas el esfuerzo' : `Guía: ${event.targetWatts} W · ${event.interval.cadence_min ?? '—'}+ rpm`, 2400);
        } else if (event.interval.type === 'free' && isSelfPaced()) {
          showBanner('info', event.interval.name, 'Bloque libre: tú regulas la potencia, el ERG se suelta', 4000);
        } else if (event.interval.type === 'free' && ergEnabled) {
          showBanner('info', event.interval.name, `${event.targetWatts} W en ERG, con tu FTP de perfil · si se siente muy duro, baja con −`, 4000);
        } else if (event.interval.type === 'free') {
          showBanner('info', event.interval.name, 'Por sensación: tú regulas la potencia', 4000);
        } else {
          showBanner('info', event.interval.name, `${event.targetWatts} W · ${event.interval.cadence_min ?? '—'}+ rpm`, 1800);
        }
        return;
      }
      case 'countdown': {
        const count = $('count');
        count.classList.add('on');
        if (cdShown !== event.secondsLeft) {
          cdShown = event.secondsLeft;
          const n = $('countN');
          const ring = $('ring');
          n.textContent = String(event.secondsLeft);
          n.className = 'n num';
          ring.className = 'ring';
          void n.offsetWidth;
          n.className = 'n num go';
          ring.className = 'ring go';
          beeper.play('tick');
        }
        $('countWhat').innerHTML = `siguiente<b>${event.next.interval.name} · ${event.next.targetWatts} W · ${event.next.interval.cadence_min ?? '—'}+ rpm</b>`;
        return;
      }
      case 'comment': {
        $('count').classList.remove('on');
        cdShown = -1;
        beeper.play(event.comment.sound ?? 'chime');
        showBanner('info', event.comment.message, event.comment.detail ?? '', 6000);
        return;
      }
      case 'rule': {
        $('count').classList.remove('on');
        cdShown = -1;
        const n = event.notification;
        if (n.kind === 'fire') {
          beeper.play(n.sound);
          const kind: BannerKind = n.level === 'danger' ? 'danger' : n.level === 'adjust' ? 'adjust' : 'info';
          // el banner de ajuste/peligro se queda hasta que se corrija (evento
          // 'recover' más abajo), no un tiempo fijo — así no desaparece solo
          // porque pasaron unos segundos aunque el problema siga.
          const holdMs = n.level === 'danger' || n.level === 'adjust' ? null : 2600;
          showBanner(kind, n.message, n.detail ?? '', holdMs);
          if (holdMs === null) bannerRule = n.rule;
          alerts.push({ t: lastElapsedS, level: n.level, message: n.message, ruleId: n.rule.id });
        } else {
          beeper.play('tick');
          showBanner('info', n.message, '', 2200);
        }
        return;
      }
      case 'paused': {
        // el loop de 1 Hz sigue corriendo: tick() es quien detecta que
        // volviste a pedalear y reanuda solo, aunque la pausa haya sido manual.
        $('btnMain').textContent = 'Continuar';
        // Con ERG apagado no se le manda un objetivo en watts: se quedaba en
        // ERG al reanudar y sin ERG se sentía atorado.
        if (ergEnabled) {
          showBanner('pause', 'Pausa', `ERG en reposo (${event.targetWatts} W) · espacio para continuar`, null);
          trainer.setTarget(event.targetWatts);
        } else {
          showBanner('pause', 'Pausa', 'espacio para continuar', null);
        }
        pushRemote();
        return;
      }
      case 'resumed': {
        $('btnMain').textContent = 'Pausar';
        showBanner('info', 'Reanuda', '', 1200);
        pushRemote();
        return;
      }
      case 'finished': {
        finish();
        return;
      }
    }
  }

  async function finish(): Promise<void> {
    sessionFinished = true;
    pushRemote(true); // el celular ve «Sesión terminada»
    sessionStorage.removeItem(REMOTE_KEY);
    stopPollLoop();
    stopAutoStartWatcher();
    wakeLock.release();

    // modo demo ("Probar sin rodillo" en Antes de empezar): nunca se graba,
    // ni local ni en la nube — ver TORQ_DESIGN.md, bug #1.
    if (isDemo) {
      appState.demoSession = false;
      void clearDraft(sessionId);
      showBanner('info', 'Terminado', 'Modo demo: no se guardó nada.', 1800);
      navigate('home');
      return;
    }

    if (rampMode && !rampDone && history.length > 0) stopRamp('manual');
    showBanner('info', 'Terminado', 'Guardando sesión…', null);
    const record: SessionRecord = {
      id: sessionId,
      workoutId: workout.id,
      workoutName: workout.name,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      ftp: appState.profile.ftp,
      samples: history,
      alerts,
      intensityChanges,
      ...(rr.ms.length ? { rr } : {}),
      source: 'torq',
      kind: 'bike_indoor',
      ...(rampDone ? { note: rampSummary(rampDone) } : {}),
    };
    await saveSession(record);
    void clearDraft(sessionId);
    appState.lastSession = record;
    appState.lastCloudSession = null;
    // en segundo plano: la sesión ya quedó guardada local, no hay que
    // esperar a la nube (ni bloquear si no hay internet) para navegar.
    if (appState.user) void pushSessionToCloud(record, appState.profile, appState.user.id);
    appState.justFinishedSession = true;
    navigate('session', record.id);
  }

  function stopPollLoop(): void {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  function driveEngineTicks(): void {
    if (pollTimer) return;
    clock.start(performance.now());
    pollTimer = setInterval(() => {
      const ticks = clock.poll(performance.now());
      for (let i = 0; i < ticks.length; i++) {
        // si un sensor se cae (o deja de mandar notificaciones sin que BLE
        // avise de la desconexión), se graban ceros en vez de congelar la
        // última lectura en silencio — así se nota en la pantalla y en el
        // registro de la sesión.
        const now = performance.now();
        const powerStale = now - lastPowerReadingAt > SENSOR_STALE_MS;
        const hrStale = now - lastHrReadingAt > SENSOR_STALE_MS;
        const events = engine.tick({
          power: powerStale ? 0 : latestPower,
          cadence: powerStale ? 0 : latestCadence,
          hr: hrStale ? 0 : latestHr,
        });
        events.forEach(handleEvent);
      }
    }, 200);
  }

  function paintBias(pct: number): void {
    const b = $('bias');
    b.textContent = `${pct}%`;
    b.className = `live-intensity-value num${pct < 100 ? ' down' : ''}`;
    beeper.play('tick');
    intensityChanges.push({ t: lastElapsedS, pct });
    if (engine.currentState === 'running') showBanner('info', `Intensidad ${pct}%`, 'se guarda en el registro', 1600);
  }

  // Modo libre (sin ERG): calle simulada en plano si el rodillo la
  // soporta (como Rouvy o MyWhoosh); si no, resistencia fija.
  let resistancePercent = 20;
  let gradePct = 0;
  const GRADE_STEP = 0.5;
  const GRADE_RANGE: [number, number] = [-5, 15];

  function applyFreeMode(): void {
    if (trainer.freeMode === 'sim') trainer.setSimulation(gradePct);
    else trainer.setResistance(resistancePercent);
  }

  function freeModeLabel(): string {
    if (trainer.freeMode === 'resistance') return `resistencia fija ${resistancePercent}% · ajusta con +/-`;
    return `${gradePct === 0 ? 'calle plana' : `pendiente ${gradePct > 0 ? '+' : ''}${gradePct.toFixed(1)} %`} · el esfuerzo lo pones con tus cambios, +/- cambia la pendiente`;
  }

  /** Repinta el % de intensidad sin registrar un ajuste (paintBias sí lo
   * registra). */
  function paintIntensityValue(): void {
    const pct = engine.intensityPct;
    const b = $('bias');
    b.textContent = `${pct}%`;
    b.className = `live-intensity-value num${pct < 100 ? ' down' : ''}`;
  }

  function paintResistance(): void {
    const b = $('bias');
    b.textContent = trainer.freeMode === 'sim' ? (gradePct === 0 ? 'Plano' : `${gradePct > 0 ? '+' : ''}${gradePct.toFixed(1)}%`) : `R ${Math.round(resistancePercent)}%`;
    b.className = 'live-intensity-value num';
  }

  // Si el rodillo rechaza la calle simulada, el adaptador ya cayó a
  // resistencia fija: solo se avisa y se repinta.
  const unsubFreeMode = trainer.onFreeModeChange((mode) => {
    if (ergEnabled && !ergReleasedForFree) return;
    paintResistance();
    if (mode === 'resistance') showBanner('info', 'Tu rodillo no tiene modo calle', `quedó en ${freeModeLabel()}`, 3200);
  });

  /** Con ERG activo, +/- ajustan la intensidad del objetivo en watts. Con
   * ERG apagado, ajustan directamente el nivel de resistencia fija —
   * dejar de mandar setTarget no basta para "soltar" el rodillo (se queda
   * pegado al último objetivo para siempre), así que sin esto no había
   * ninguna forma de hacerlo más fácil/difícil una vez apagado el ERG. */
  function adjustIntensity(deltaPct: number): void {
    if (ergFollowing() || guided) {
      paintBias(engine.adjustIntensityPct(deltaPct));
      return;
    }
    if (trainer.freeMode === 'sim') {
      gradePct = Math.min(GRADE_RANGE[1], Math.max(GRADE_RANGE[0], gradePct + Math.sign(deltaPct) * GRADE_STEP));
    } else {
      resistancePercent = Math.min(100, Math.max(0, resistancePercent + deltaPct));
    }
    applyFreeMode();
    paintResistance();
    beeper.play('tick');
  }

  $('bMinus').addEventListener('click', () => adjustIntensity(-5));
  $('bPlus').addEventListener('click', () => adjustIntensity(5));

  function closeMenu(): void {
    $('menu').classList.remove('on');
  }

  $('menuBtn').addEventListener('click', () => $('menu').classList.toggle('on'));

  function onDocClick(e: MouseEvent): void {
    if (!$('menuWrap').contains(e.target as Node)) closeMenu();
  }
  document.addEventListener('click', onDocClick);

  /** Único lugar que prende/apaga ERG — lo disparan dos controles: el botón
   * rápido siempre visible en la barra superior (id erg-quick, agregado
   * porque el de abajo, enterrado en el menú "⋯", no era lo bastante
   * visible para algo que ahora el coach le pide al atleta cambiar A MITAD
   * de un workout, no solo como ajuste de configuración) y el item del
   * menú, que se queda por si alguien ya tenía el hábito de usarlo ahí. */
  function toggleErg(): void {
    closeMenu();
    ergEnabled = !ergEnabled;
    const label = `ERG: ${ergEnabled ? 'activado' : 'desactivado'}`;
    $('menuErg').textContent = label;
    $('erg-quick').textContent = ergEnabled ? '⚡ ERG' : '⚡ ERG off';
    $('erg-quick').classList.toggle('off', !ergEnabled);
    if (ergEnabled) {
      // al reactivarlo, vuelve a mandar el objetivo actual de inmediato en
      // vez de esperar al próximo tick para que el rodillo enganche ya —
      // salvo en un bloque libre, que sigue suelto hasta que termine
      if (isSelfPaced()) {
        applyFreeMode();
        ergReleasedForFree = true;
      } else {
        ergReleasedForFree = false;
        trainer.setTarget(lastTargetWatts);
      }
      // repinta el % de intensidad sin pasar por paintBias: esa función
      // también registra un ajuste de intensidad y no queremos un renglón
      // falso en el historial solo por haber prendido el ERG de nuevo
      if (ergReleasedForFree) paintResistance();
      else paintIntensityValue();
    } else {
      // sin esto el rodillo se queda pegado al último objetivo en watts
      // para siempre — no basta con dejar de mandarle setTarget.
      applyFreeMode();
      paintResistance();
    }
    showBanner('info', `ERG ${ergEnabled ? 'activado' : 'desactivado'}`, ergEnabled ? '' : freeModeLabel(), 2600);
  }
  $('menuErg').addEventListener('click', toggleErg);
  $('erg-quick').addEventListener('click', toggleErg);

  if (!ergEnabled) {
    $('menuErg').textContent = 'ERG: desactivado';
    $('erg-quick').textContent = '⚡ ERG off';
    $('erg-quick').classList.add('off');
    applyFreeMode();
    paintResistance();
    if (freeRide) {
      showBanner(
        'info',
        'Rodada libre',
        sensorOnly ? freeRideSensorLine() : `sin ERG: tú pones el ritmo · ${freeModeLabel()}`,
        5000,
      );
    } else {
      showBanner('info', 'Sesión por sensación: sin ERG', freeModeLabel(), 4000);
    }
  }
  /** Qué graba la rodada libre sin rodillo y cómo arranca. */
  function freeRideSensorLine(): string {
    const parts = [hr?.state === 'connected' ? 'tu pulso' : null, noCadence ? null : 'tu cadencia'].filter(Boolean);
    const what = parts.length ? `se graba ${parts.join(' y ')}` : 'se graba solo el tiempo';
    return `sin rodillo: ${what} · ${noCadence ? 'arranca y pausa con el botón' : 'dale «Empezar» o pedalea'}`;
  }
  // Rodada libre: nada de ERG ni objetivos en pantalla. Sin rodillo
  // inteligente tampoco hay dureza que ajustar con +/−.
  const hide = (el: Element | null) => el && ((el as HTMLElement).style.display = 'none');
  if (freeRide) {
    hide($('zonePill'));
    hide($('zoneStrip'));
    hide($('menuFtp'));
    hide(container.querySelector('.live-target-wrap'));
    if (sensorOnly) hide(container.querySelector('.live-intensity'));
  }
  // Sin rodillo inteligente (o en la rodada libre) no hay ERG que prender, ni
  // potencia medida que comparar con el objetivo.
  if (freeRide || sensorOnly) {
    hide($('erg-quick'));
    hide($('menuErg'));
  }
  if (sensorOnly) hide(container.querySelector('.live-power-rangebar'));
  if (guided) {
    const label = container.querySelector('.live-target-label');
    if (label) label.textContent = 'guía (no se mide)';
    showBanner('info', 'Sin rodillo', `los watts son tu guía, no se graban · ${noCadence ? 'arranca y pausa con el botón' : 'dale «Empezar» o pedalea'}`, 5000);
  }

  $('menuFtp').addEventListener('click', () => {
    closeMenu();
    const raw = window.prompt('Nuevo FTP (W):', String(appState.profile.ftp));
    if (raw === null) return;
    const v = Number(raw);
    if (!Number.isFinite(v) || v <= 0) return;
    appState.profile = { ...appState.profile, ftp: v };
    appState.persistProfile();
    engine.updateProfile(appState.profile);
    $('menuFtp').textContent = `FTP: ${v} W`;
    showBanner('info', 'FTP actualizado', `${v} W`, 1600);
  });

  $('menuRules').addEventListener('click', () => {
    closeMenu();
    $('rules').classList.toggle('on');
  });

  $('menuLimits').addEventListener('click', () => {
    closeMenu();
    $('limits').classList.toggle('on');
  });

  $('menuFinish').addEventListener('click', () => {
    closeMenu();
    if (engine.currentState === 'idle' || engine.currentState === 'finished') return;
    if (!window.confirm('¿Terminar el entrenamiento y guardar la sesión?')) return;
    finish();
  });

  // "Salir sin guardar" pierde toda la sesión sin vuelta atrás, y vive junto
  // a "Terminar y guardar" (la acción buena, la que se usa todo el tiempo) —
  // un solo tap mal puesto ahí sería carísimo. En vez de un window.confirm
  // (que el reflejo de "aceptar todo" salta sin leer), exige mantener
  // presionado: un toque accidental nunca dura lo suficiente.
  const DISCARD_HOLD_MS = 1400;
  let discardHoldTimer: ReturnType<typeof setTimeout> | null = null;

  function cancelDiscardHold(): void {
    if (discardHoldTimer) {
      clearTimeout(discardHoldTimer);
      discardHoldTimer = null;
    }
    document.getElementById('menuDiscard')?.classList.remove('holding');
  }

  function runDiscard(): void {
    closeMenu();
    sessionFinished = true; // evita que el cleanup del desmontaje autoguarde un draft
    stopPollLoop();
    stopAutoStartWatcher();
    wakeLock.release();
    void clearDraft(sessionId);
    navigate('home');
  }

  $('menuDiscard').addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (engine.currentState === 'idle') {
      runDiscard();
      return;
    }
    $('menuDiscard').classList.add('holding');
    discardHoldTimer = setTimeout(() => {
      discardHoldTimer = null;
      runDiscard();
    }, DISCARD_HOLD_MS);
  });
  $('menuDiscard').addEventListener('pointerup', cancelDiscardHold);
  $('menuDiscard').addEventListener('pointerleave', cancelDiscardHold);
  $('menuDiscard').addEventListener('pointercancel', cancelDiscardHold);
  window.addEventListener('blur', cancelDiscardHold);

  function toggleRun(): void {
    if (engine.currentState === 'idle') {
      stopAutoStartWatcher();
      beeper.unlock();
      wakeLock.acquire();
      $('btnMain').textContent = 'Pausar';
      engine.start(resumeAtS).forEach(handleEvent);
      // Solo en un arranque de verdad (no al recuperar un borrador tras un
      // reload) — y después de los eventos de arranque del motor, para que
      // gane sobre el banner de "primer bloque" en vez de que ese la tape.
      // Tiempo generoso (no los 1.6-3.2s de los banners de ánimo): es la
      // única vez que el atleta lee esto antes de subirse de verdad.
      if (resumeAtS === 0 && workout.description) showBanner('info', 'Antes de arrancar', workout.description, 10000);
      driveEngineTicks();
    } else if (engine.currentState === 'running') {
      engine.pause().forEach(handleEvent);
    } else if (engine.currentState === 'paused') {
      engine.resume().forEach(handleEvent);
    }
  }

  $('btnMain').addEventListener('click', toggleRun);

  /** Como en Rouvy: si pedaleas unos segundos antes de tocar nada, arranca
   * solo. Deja de vigilar en cuanto la sesión empieza (por acá o por el
   * botón/espacio). */
  function startAutoStartWatcher(): void {
    if (autoStartTimer) return;
    autoStartTimer = setInterval(() => {
      if (engine.currentState !== 'idle') {
        stopAutoStartWatcher();
        return;
      }
      if (latestCadence > 0) {
        autoStartStreak++;
        if (autoStartStreak >= AUTO_START_PEDAL_S) toggleRun();
      } else {
        autoStartStreak = 0;
      }
    }, 1000);
  }

  function stopAutoStartWatcher(): void {
    if (autoStartTimer) clearInterval(autoStartTimer);
    autoStartTimer = null;
  }

  startAutoStartWatcher();

  // ── Control con el celular (ui/screens/remote.ts, sync/remote.ts) ──────
  // El código vive en la pestaña (sessionStorage): si se recarga la página a
  // media sesión, el celular se vuelve a enganchar solo.
  const REMOTE_KEY = 'torq-remote-code';
  let remoteLink: RemoteLink<RemoteState> | null = null;
  let remoteStatus: RemoteLinkStatus = 'offline';
  let remoteSeenAt = 0;
  let remoteLastSent: RemoteState | null = null;
  let remoteAckId: number | null = null;
  function remoteCode(): string {
    const saved = sessionStorage.getItem(REMOTE_KEY);
    if (isRemoteCode(saved)) return saved;
    const fresh = newRemoteCode();
    sessionStorage.setItem(REMOTE_KEY, fresh);
    return fresh;
  }
  const phoneConnected = (): boolean => remoteSeenAt > 0 && performance.now() - remoteSeenAt < REMOTE_STALE_MS;

  function remoteSnapshot(): RemoteState {
    const following = ergFollowing();
    const mode: RemoteState['mode'] = following ? 'erg' : trainer.freeMode === 'sim' ? 'sim' : 'resistance';
    const asking = rampAskingFor !== null && !rampDone ? `¿Qué tan duro fue el escalón de ${workout.intervals[rampAskingFor]?.watts ?? ''} W?` : null;
    let level: string;
    if (following) level = `${engine.intensityPct}%`;
    else if (mode === 'sim') level = gradePct === 0 ? 'Plano' : `${gradePct > 0 ? '+' : ''}${gradePct.toFixed(1)}%`;
    else level = `R ${Math.round(resistancePercent)}%`;
    return {
      run: sessionFinished ? 'finished' : engine.currentState,
      mode,
      level,
      levelLabel: following ? 'intensidad' : mode === 'sim' ? 'pendiente' : 'resistencia',
      block: workout.intervals[currentIndex0]?.name ?? workout.name,
      blockLeftS: Math.round(currentTimeLeft),
      targetW: following && lastTargetWatts > 0 ? Math.round(lastTargetWatts) : null,
      rpeAsk: asking,
      ramp: rampMode && !rampByHr && !rampDone,
      ackId: remoteAckId,
    };
  }

  /** Le manda su estado al celular solo si cambió algo (o si se pide). */
  function pushRemote(force = false): void {
    if (!remoteLink) return;
    const snap = remoteSnapshot();
    if (!force && sameRemoteState(remoteLastSent, snap)) return;
    remoteLastSent = snap;
    remoteLink.send(snap);
  }

  function paintRemote(): void {
    const connected = phoneConnected() && remoteStatus === 'online';
    const chip = $('remoteChip');
    chip.hidden = !remoteLink;
    chip.classList.toggle('on', connected);
    const status = $('remotePairStatus');
    status.textContent = remoteStatus === 'offline' && remoteLink ? 'Sin conexión con el servidor: revisa tu internet' : connected ? '✓ Celular conectado' : 'Esperando al celular…';
    status.classList.toggle('ok', connected);
  }

  function onRemoteCommand(cmd: RemoteCommand): void {
    const firstContact = !phoneConnected();
    remoteSeenAt = performance.now();
    remoteAckId = cmd.id;
    switch (cmd.kind) {
      case 'harder':
        adjustIntensity(5);
        break;
      case 'easier':
        adjustIntensity(-5);
        break;
      case 'toggle':
        if (!sessionFinished) toggleRun();
        break;
      case 'rpe':
        answerRampRpe(cmd.value);
        break;
      case 'ramp-stop':
        rampStopNow();
        break;
      case 'hello':
        break;
    }
    if (firstContact) {
      showBanner('info', 'Celular conectado', 'ya puedes controlar la sesión desde ahí', 2400);
      // si estaba el QR abierto, se cierra solo: ya no hace falta
      setTimeout(() => ($('remotePair').hidden = true), 900);
    }
    paintRemote();
    pushRemote(true); // siempre responde: así el celular mide la demora
  }

  function startRemoteHost(): void {
    if (remoteLink || !remoteAvailable()) return;
    remoteLink = hostRemote(remoteCode(), onRemoteCommand, (st) => {
      remoteStatus = st;
      if (st === 'online') pushRemote(true);
      paintRemote();
    });
    paintRemote();
  }

  function openRemotePair(): void {
    closeMenu();
    // un toque en la laptop: aprovecha para habilitar el audio, por si la
    // sesión se arranca desde el celular (sin un toque aquí no sonarían los beeps)
    beeper.unlock();
    if (!remoteAvailable()) {
      showBanner('info', 'Sin servidor', 'el control con el celular necesita conexión a Torq', 3200);
      return;
    }
    startRemoteHost();
    const url = remoteUrl(location.origin, location.pathname, remoteCode());
    $('remotePairQr').innerHTML = renderSVG(url, { border: 2 });
    $('remotePairCopy').onclick = () => {
      void navigator.clipboard?.writeText(url).then(() => showBanner('info', 'Enlace copiado', 'ábrelo en tu celular', 1800));
    };
    $('remotePair').hidden = false;
    paintRemote();
  }

  $('menuRemote').addEventListener('click', openRemotePair);
  $('remoteChip').addEventListener('click', openRemotePair);
  $('remotePairClose').addEventListener('click', () => ($('remotePair').hidden = true));
  $('remotePair').addEventListener('click', (e) => {
    if (e.target === $('remotePair')) $('remotePair').hidden = true;
  });
  // Cada segundo: repinta el estado del celular y le manda lo que cambió
  // (bloque nuevo, pausa, intensidad). Si nada cambió, no se manda nada.
  const remoteWatch = setInterval(() => {
    paintRemote();
    pushRemote();
  }, 1000);
  // ya estaba emparejado en esta pestaña (recarga a media sesión)
  if (isRemoteCode(sessionStorage.getItem(REMOTE_KEY))) startRemoteHost();

  function onKeydown(e: KeyboardEvent): void {

    if (e.code === 'Space') {
      e.preventDefault();
      toggleRun();
    } else if (e.code === 'ArrowUp') {
      e.preventDefault();
      adjustIntensity(1);
    } else if (e.code === 'ArrowDown') {
      e.preventDefault();
      adjustIntensity(-1);
    } else if (e.code === 'PageUp') {
      // los controles de presentación (clickers) mandan estas teclas
      e.preventDefault();
      adjustIntensity(5);
    } else if (e.code === 'PageDown') {
      e.preventDefault();
      adjustIntensity(-5);
    } else if (rampAskingFor !== null && /^(Digit|Numpad)\d$/.test(e.code)) {
      // RPE de la rampa con el teclado: 1-9, y 0 = 10
      const n = Number(e.code.slice(-1));
      answerRampRpe(n === 0 ? 10 : n);
    }
  }
  window.addEventListener('keydown', onKeydown);
  window.addEventListener('resize', draw);

  paintBlockHeader();
  paintTimeline();
  draw();

  return () => {
    // si se navega fuera de Entrenar sin terminar (o sin haber llegado a
    // pedalear), el draft que haya en disco queda como está — Inicio lo
    // ofrece recuperar la próxima vez que se cargue la app.
    if (!sessionFinished && history.length > 0) flushDraft();
    stopPollLoop();
    stopAutoStartWatcher();
    clearInterval(remoteWatch);
    remoteLink?.close();
    remoteLink = null;
    wakeLock.release();
    document.removeEventListener('visibilitychange', onVisibilityChange);
    document.removeEventListener('click', onDocClick);
    window.removeEventListener('keydown', onKeydown);
    window.removeEventListener('resize', draw);
    window.removeEventListener('blur', cancelDiscardHold);
    cancelDiscardHold();
    unsubTrainerState();
    unsubFreeMode();
    unsubHrState?.();
    unsubTrainerReading();
    unsubHrReading?.();
    unsubRr?.();
    if (bannerTimer) clearTimeout(bannerTimer);
    ridePinonHide();
  };
}
