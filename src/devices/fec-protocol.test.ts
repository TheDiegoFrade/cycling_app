import { describe, expect, it } from 'vitest';
import { buildFecBasicResistance, buildFecTargetPower, buildFecTrackResistance, parseFecMessage } from './fec-protocol';

const xor = (bytes: number[]) => bytes.reduce((a, b) => a ^ b, 0);

describe('Tacx FE-C', () => {
  it('ERG: page 49 con la potencia en 0.25 W y checksum correcto', () => {
    const msg = Array.from(buildFecTargetPower(200));
    expect(msg.slice(0, 4)).toEqual([0xa4, 0x09, 0x4f, 0x05]);
    expect(msg[4]).toBe(0x31);
    expect(msg[10] | (msg[11] << 8)).toBe(800);
    expect(msg).toHaveLength(13);
    expect(msg[12]).toBe(xor(msg.slice(0, 12)));
  });

  it('resistencia fija: page 48 en pasos de 0.5 %', () => {
    const msg = Array.from(buildFecBasicResistance(20));
    expect(msg[4]).toBe(0x30);
    expect(msg[11]).toBe(40);
    expect(msg[12]).toBe(xor(msg.slice(0, 12)));
  });

  it('calle simulada: page 51 con pendiente desplazada 200 % y Crr 0.004', () => {
    const plano = Array.from(buildFecTrackResistance(0));
    expect(plano[4]).toBe(0x33);
    expect(plano[9] | (plano[10] << 8)).toBe(20000);
    expect(plano[11]).toBe(80);
    const subida = Array.from(buildFecTrackResistance(5.5));
    expect(subida[9] | (subida[10] << 8)).toBe(20550);
    const bajada = Array.from(buildFecTrackResistance(-3));
    expect(bajada[9] | (bajada[10] << 8)).toBe(19700);
  });

  it('lee potencia (12 bits) y cadencia de la page 25', () => {
    // 257 W = 0x101: LSB 0x01, nibble bajo del byte siguiente 0x1 (el alto es estado)
    const page = [0x19, 7, 92, 0, 0, 0x01, 0x31, 0];
    const msg = [0xa4, 0x09, 0x4e, 0x05, ...page];
    msg.push(xor(msg));
    expect(parseFecMessage(new DataView(new Uint8Array(msg).buffer))).toEqual({ power: 257, cadence: 92 });
  });

  it('ignora otras pages, valores inválidos y paquetes cortos sin lanzar', () => {
    const general = [0xa4, 0x09, 0x4e, 0x05, 0x10, 0, 0, 0, 0, 0, 0, 0, 0];
    expect(parseFecMessage(new DataView(new Uint8Array(general).buffer))).toBeNull();
    const invalid = [0xa4, 0x09, 0x4e, 0x05, 0x19, 0, 0xff, 0, 0, 0xff, 0x0f, 0, 0];
    expect(parseFecMessage(new DataView(new Uint8Array(invalid).buffer))).toEqual({ power: null, cadence: null });
    expect(parseFecMessage(new DataView(new Uint8Array([0xa4, 0x09]).buffer))).toBeNull();
  });
});
