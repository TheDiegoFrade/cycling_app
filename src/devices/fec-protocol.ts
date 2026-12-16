/** Tacx FE-C por Bluetooth: el protocolo propio de Tacx. Muchos Tacx (Flux,
 * Vortex, Bushido, Genius, Neo con firmware viejo) no anuncian FTMS, solo
 * este servicio, y por eso no aparecían en el selector de Chrome. Por dentro
 * son mensajes ANT+ FE-C (los mismos «data pages») metidos en una
 * característica BLE. Aislado de Web Bluetooth para probarlo sin hardware. */

export const TACX_FEC_SERVICE = '6e40fec1-b5a3-f393-e0a9-e50e24dcca9e';
/** Del rodillo a la app (notify). */
export const TACX_FEC_RX = '6e40fec2-b5a3-f393-e0a9-e50e24dcca9e';
/** De la app al rodillo (write). */
export const TACX_FEC_TX = '6e40fec3-b5a3-f393-e0a9-e50e24dcca9e';

const SYNC = 0xa4;
const MSG_BROADCAST = 0x4e;
const MSG_ACKNOWLEDGED = 0x4f;
const CHANNEL = 0x05;

export const FEC_PAGE = {
  trainerData: 0x19,
  basicResistance: 0x30,
  targetPower: 0x31,
  trackResistance: 0x33,
} as const;

/** Envuelve una data page de 8 bytes como mensaje ANT «acknowledged». */
function wrap(page: number[]): Uint8Array {
  const msg = [SYNC, 0x09, MSG_ACKNOWLEDGED, CHANNEL, ...page];
  const checksum = msg.reduce((acc, b) => acc ^ b, 0);
  return new Uint8Array([...msg, checksum]);
}

/** Page 49: ERG, potencia objetivo en 0.25 W. */
export function buildFecTargetPower(watts: number): Uint8Array {
  const raw = Math.max(0, Math.min(0xfffe, Math.round(watts * 4)));
  return wrap([FEC_PAGE.targetPower, 0xff, 0xff, 0xff, 0xff, 0xff, raw & 0xff, (raw >> 8) & 0xff]);
}

/** Page 48: resistencia fija, 0–100 % en pasos de 0.5 %. */
export function buildFecBasicResistance(percent: number): Uint8Array {
  const raw = Math.max(0, Math.min(200, Math.round(percent * 2)));
  return wrap([FEC_PAGE.basicResistance, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, raw]);
}

/** Page 51: calle simulada. Pendiente en 0.01 % con offset de −200 %, Crr en
 * pasos de 5·10⁻⁵ (0.004 = asfalto, igual que en FTMS). */
export function buildFecTrackResistance(gradePct: number, crr = 0.004): Uint8Array {
  const grade = Math.max(0, Math.min(40000, Math.round((gradePct + 200) * 100)));
  const crrRaw = Math.max(0, Math.min(254, Math.round(crr / 0.00005)));
  return wrap([FEC_PAGE.trackResistance, 0xff, 0xff, 0xff, 0xff, grade & 0xff, (grade >> 8) & 0xff, crrRaw]);
}

export interface FecReading {
  power: number | null;
  cadence: number | null;
}

/** Lee potencia y cadencia de la page 25 (datos del rodillo). Las demás
 * pages (velocidad, estado) se ignoran: devuelven null. Un paquete corto o
 * mal formado tampoco lanza (corre dentro del callback nativo). */
export function parseFecMessage(data: DataView): FecReading | null {
  if (data.byteLength < 12) return null;
  if (data.getUint8(0) !== SYNC || data.getUint8(2) !== MSG_BROADCAST) return null;
  const p = 4; // la data page empieza después de sync, largo, tipo y canal
  if (data.getUint8(p) !== FEC_PAGE.trainerData) return null;
  const cadenceRaw = data.getUint8(p + 2);
  const powerRaw = data.getUint8(p + 5) | ((data.getUint8(p + 6) & 0x0f) << 8);
  return {
    cadence: cadenceRaw === 0xff ? null : cadenceRaw,
    power: powerRaw === 0xfff ? null : powerRaw,
  };
}
