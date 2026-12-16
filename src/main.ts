import './ui/styles.css';
import type { Screen } from './ui/router';
import { getRouteParam, refresh, registerScreen, startRouter } from './ui/router';
import { installClickSound } from './ui/click-sound';
import { schedulePinonGuide, schedulePinonPeek, startPinonBlink } from './ui/pinon';
import { schedulePinonTour } from './ui/pinon-tour';
import { humanCoachName } from './ui/coach-notice';
import { mountPinonChat } from './ui/pinon-chat-launcher';
import { withSidebar } from './ui/sidebar';
import { renderCalendar } from './ui/screens/calendar';
import { renderConnect } from './ui/screens/connect';
import { renderForma } from './ui/screens/history';
import { renderHome } from './ui/screens/home';
import { renderLibrary } from './ui/screens/library';
import { renderLimits } from './ui/screens/limits';
import { renderLogin } from './ui/screens/login';
import { renderLogSession } from './ui/screens/log-session';
import { renderAcceptInvite } from './ui/screens/accept-invite';
import { renderCoachInvite } from './ui/screens/coach-invite';
import { renderCoachAthletes } from './ui/screens/coach-athletes';
import { renderCoachAthlete } from './ui/screens/coach-athlete';
import { renderCoachWeek } from './ui/screens/coach-week';
import { renderCoachLibrary } from './ui/screens/coach-library';
import { renderCoachWeeks } from './ui/screens/coach-weeks';
import { renderCoachReview } from './ui/screens/coach-review';
import { renderReview } from './ui/screens/review';
import { renderCoachSession } from './ui/screens/coach-session';
import { renderPerfil } from './ui/screens/perfil';
import { renderSummary } from './ui/screens/summary';
import { renderTrain } from './ui/screens/train';
import { renderRemote } from './ui/screens/remote';
import { appState } from './ui/state';
import { genderOf } from './core/gender';
import { stopAmbientTrack } from './ui/ambient-audio';
import { handleStravaRedirect } from './sync/strava';
import { installDomTips } from './ui/chart-hover';
import { maybeShowPasswordReset } from './ui/password-reset';
import { renderTermsGate } from './ui/terms-gate';
import { renderInviteSignup } from './ui/screens/invite-signup';
import { maybeCompleteSignup } from './ui/invite-signup';
import { maybeConfirmBillingReturn } from './ui/pricing';
import { renderAdminWaitlist } from './ui/screens/admin-waitlist';
import { renderAdminCoaches } from './ui/screens/admin-coaches';
import { renderAdminSales } from './ui/screens/admin-sales';
import { renderAdminClients } from './ui/screens/admin-clients';
import { renderAdminMetrics } from './ui/screens/admin-metrics';
import { renderCoachApply } from './ui/screens/coach-apply';

type RenderFn = (container: HTMLElement) => (() => void) | void;

/** Si hay Supabase configurado y nadie inició sesión, cualquier pantalla
 * (menos "Cuenta") se reemplaza por el login — la app es privada, no un
 * sitio público que cualquiera puede usar sin cuenta. */
function guarded(render: RenderFn): RenderFn {
  return (container) => {
    if (appState.cloudEnabled && !appState.user) return renderLogin(container);
    // Nadie usa la app sin aceptar los términos vigentes (ver ui/terms-gate.ts).
    // Solo `false` bloquea: si no se pudo saber (sin internet), no se bloquea.
    if (appState.cloudEnabled && appState.termsAccepted === false) return renderTermsGate(container, () => refresh());
    return render(container);
  };
}

/** Piñón explica estas pantallas la primera vez y se asoma en las del
 * atleta (ver ui/pinon.ts). Su cleanup va
 * junto con el de la pantalla: el router lo corre al cambiar de pantalla. Al
 * envolver por dentro de guarded(), nunca aparece en el login. */
function withPinon(screen: Screen, render: RenderFn): RenderFn {
  return (container) => {
    const cleanup = render(container);
    const stopPeek = schedulePinonPeek(screen, container);
    const stopGuide = schedulePinonGuide(screen, container, genderOf(appState.profile.sex));
    // la primera vez en Inicio, el recorrido por toda la app (ver ui/pinon-tour.ts)
    const stopTour =
      screen === 'home' && !appState.coach.isCoach
        ? schedulePinonTour(container, { name: appState.displayName(), gender: genderOf(appState.profile.sex), humanCoach: !!humanCoachName() })
        : () => {};
    const stopChat = mountPinonChat(screen);
    return () => {
      stopPeek();
      stopGuide();
      stopTour();
      stopChat();
      if (cleanup) cleanup();
    };
  };
}

// Home, Plan, Historial, Forma y Perfil viven detrás de la barra lateral fija
// (ver TORQ_DESIGN.md, "Navegación"); Prepare/Sesión en vivo/Login no la usan.
const ADMIN_SCREENS: Record<string, (c: HTMLElement) => void> = {
  coaches: renderAdminCoaches,
  sales: renderAdminSales,
  clients: renderAdminClients,
  metrics: renderAdminMetrics,
};

const SCREENS_TO_GUARD: [Screen, RenderFn][] = [
  ['home', withPinon('home', withSidebar('home', renderHome))],
  ['plan', withPinon('plan', withSidebar('plan', renderCalendar))],
  ['library', withPinon('library', withSidebar('library', renderLibrary))],
  ['prepare', renderConnect],
  ['train', renderTrain],
  ['session', withPinon('session', withSidebar(null, renderSummary))],
  ['form', withPinon('form', withSidebar('form', renderForma))],
  ['profile', withPinon('profile', withSidebar('profile', renderPerfil))],
  ['limits', renderLimits],
  // Registrar fuerza/movilidad (#/log, #/log/:id) — se llega desde Plan.
  ['log', withSidebar('plan', renderLogSession)],
  // Vista del coach: el atleta abre #/invite/:token; el coach invita desde
  // #/coach-invite (solo cuentas con profiles.is_coach).
  ['invite', withSidebar(null, renderAcceptInvite)],
  ['coach-invite', withSidebar('coach-invite', renderCoachInvite)],
  ['coach-athletes', withSidebar('coach-athletes', renderCoachAthletes)],
  ['coach-athlete', withSidebar('coach-athletes', renderCoachAthlete)],
  ['coach-week', withSidebar('coach-athletes', renderCoachWeek)],
  ['coach-library', withSidebar('coach-library', renderCoachLibrary)],
  ['coach-weeks', withSidebar('coach-weeks', renderCoachWeeks)],
  // Revisión mensual: el coach en #/coach-review/:atleta/:mes; el atleta ve
  // las publicadas en #/review (se llega desde Perfil).
  ['coach-review', withSidebar('coach-athletes', renderCoachReview)],
  ['review', withSidebar('profile', renderReview)],
  // Detalle de una sesión de un atleta, con descarga del .fit.
  ['coach-session', withSidebar('coach-athletes', renderCoachSession)],
  // Solo administradores: #/admin (lista de espera), #/admin/coaches
  // (invitar y aprobar coaches), #/admin/sales (ventas del mes para la
  // factura global), #/admin/clients (clientes gratis o con descuento) y
  // #/admin/metrics (métricas del negocio), ver
  // screens/admin-*.ts.
  ['admin', withSidebar(null, (c) => (ADMIN_SCREENS[getRouteParam() ?? ''] ?? renderAdminWaitlist)(c))],
  // Solicitud para ser coach: solo con la invitación de Torq (#/coach-apply/:token).
  ['coach-apply', withSidebar(null, renderCoachApply)],
];

SCREENS_TO_GUARD.forEach(([screen, render]) => {
  // El link de invitación de un coach también sirve para crear la cuenta:
  // sin sesión, en vez del login, se pide el correo (ver invite-signup.ts).
  if (screen === 'invite') {
    const g = guarded(render);
    registerScreen(screen, (container) => (appState.cloudEnabled && !appState.user ? renderInviteSignup(container) : g(container)));
    return;
  }
  registerScreen(screen, guarded(render));
});
registerScreen('login', renderLogin); // nunca bloqueada: si no, nadie podría iniciar sesión
// Control remoto en el celular (#/remote/:código): se abre con el QR de la
// sesión, sin iniciar sesión ni sidebar. El código del QR es la llave.
registerScreen('remote', renderRemote);

installDomTips();
installClickSound();
startPinonBlink();
const app = document.querySelector<HTMLDivElement>('#app')!;
app.innerHTML = '<div class="screen"><p class="hint">Cargando…</p></div>';

appState.boot().then(async () => {
  startRouter(app);
  // recalcula qué pantalla mostrar en cuanto cambia el login (entrar, salir,
  // sesión restaurada) — sin esto, tras iniciar sesión seguiríamos viendo el
  // formulario de login hasta el siguiente cambio de hash.
  appState.onAuthChange(() => {
    if (appState.user) stopAmbientTrack(); // la música es solo del login, no de la app
    refresh();
  });

  // si venimos de que Strava nos mandó de vuelta con ?code=..., ya hay
  // sesión de Supabase (boot() terminó) para poder llamar a la Edge
  // Function que hace el intercambio de tokens.
  await handleStravaRedirect();
  refresh();
  // Volvimos del link de "olvidé mi contraseña": pide la nueva.
  maybeShowPasswordReset();
  // Volvimos del correo de invitación: crear la contraseña.
  await maybeCompleteSignup();
  // Volvimos del pago (Stripe Checkout): confirmar la suscripción.
  maybeConfirmBillingReturn();
});
