import { afterEach, describe, expect, it, vi } from 'vitest';
import { BleTrainerAdapter } from './ftms';
import { CONTROL_POINT_OPCODE, CONTROL_POINT_RESULT } from './ftms-protocol';

/** Rodillo FTMS falso: guarda cada comando del control point y deja
 * responderle con un código de resultado, como lo haría uno real. */
function fakeTrainer(opts: { simulation: boolean | null }) {
  const writes: number[][] = [];
  const control = Object.assign(new EventTarget(), {
    value: null as DataView | null,
    async writeValueWithResponse(v: Uint8Array) {
      writes.push(Array.from(v));
    },
    async startNotifications() {
      return control;
    },
  });
  const plain = () =>
    Object.assign(new EventTarget(), {
      value: null,
      async startNotifications() {
        return this;
      },
    });
  const features = {
    async readValue() {
      const target = (1 << 2) | (1 << 3) | (opts.simulation ? 1 << 13 : 0);
      return new DataView(new Uint8Array([0, 0, 0, 0, target & 0xff, (target >> 8) & 0xff, 0, 0]).buffer);
    },
  };
  const service = {
    async getCharacteristic(name: string) {
      if (name === 'fitness_machine_control_point') return control;
      if (name === 'fitness_machine_feature') {
        if (opts.simulation === null) throw new Error('no expuesta');
        return features;
      }
      return plain();
    },
  };
  const device = Object.assign(new EventTarget(), {
    gatt: { async connect() { return { async getPrimaryService() { return service; } }; }, disconnect() {} },
  });
  const respond = (opCode: number, result: number) => {
    control.value = new DataView(new Uint8Array([0x80, opCode, result]).buffer);
    control.dispatchEvent(new Event('characteristicvaluechanged'));
  };
  return { device, writes, respond };
}

async function connected(opts: { simulation: boolean | null }) {
  const fake = fakeTrainer(opts);
  vi.stubGlobal('navigator', { bluetooth: { requestDevice: async () => fake.device } });
  const trainer = new BleTrainerAdapter();
  await trainer.connect();
  return { trainer, ...fake };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const opcodes = (writes: number[][]) => writes.map((w) => w[0]);

afterEach(() => vi.unstubAllGlobals());

describe('BleTrainerAdapter sin ERG', () => {
  it('usa la calle simulada si el rodillo la anuncia', async () => {
    const { trainer, writes } = await connected({ simulation: true });
    expect(trainer.freeMode).toBe('sim');
    trainer.setSimulation(0);
    await flush();
    expect(opcodes(writes).at(-1)).toBe(CONTROL_POINT_OPCODE.setIndoorBikeSimulation);
  });

  it('cae a resistencia fija si el rodillo no la anuncia', async () => {
    const { trainer, writes } = await connected({ simulation: false });
    expect(trainer.freeMode).toBe('resistance');
    trainer.setSimulation(0);
    await flush();
    expect(opcodes(writes).at(-1)).toBe(CONTROL_POINT_OPCODE.setResistanceLevel);
  });

  it('si rechaza la calle simulada, avisa y pasa a resistencia fija (no a ERG)', async () => {
    const { trainer, writes, respond } = await connected({ simulation: null });
    const modes: string[] = [];
    trainer.onFreeModeChange((m) => modes.push(m));
    trainer.setSimulation(0);
    await flush();
    respond(CONTROL_POINT_OPCODE.setIndoorBikeSimulation, CONTROL_POINT_RESULT.opCodeNotSupported);
    await flush();
    expect(modes).toEqual(['resistance']);
    expect(opcodes(writes).at(-1)).toBe(CONTROL_POINT_OPCODE.setResistanceLevel);
  });

  it('si rechaza la resistencia fija, no lo regresa a ERG a escondidas', async () => {
    const { trainer, writes, respond } = await connected({ simulation: false });
    trainer.setResistance(20);
    await flush();
    const before = writes.length;
    respond(CONTROL_POINT_OPCODE.setResistanceLevel, CONTROL_POINT_RESULT.opCodeNotSupported);
    await flush();
    expect(writes.length).toBe(before);
  });

  it('si pierde el control en modo calle, lo recupera en modo calle', async () => {
    const { trainer, writes, respond } = await connected({ simulation: true });
    trainer.setSimulation(1);
    await flush();
    respond(CONTROL_POINT_OPCODE.setIndoorBikeSimulation, CONTROL_POINT_RESULT.controlNotPermitted);
    await flush();
    await flush();
    expect(opcodes(writes).slice(-3)).toEqual([CONTROL_POINT_OPCODE.requestControl, CONTROL_POINT_OPCODE.start, CONTROL_POINT_OPCODE.setIndoorBikeSimulation]);
    expect(opcodes(writes)).not.toContain(undefined);
    expect(opcodes(writes).filter((o) => o === CONTROL_POINT_OPCODE.setTargetPower)).toHaveLength(1); // solo el del enganche inicial
  });
});

describe('BleTrainerAdapter al conectar', () => {
  it('reintenta si Chrome falla el primer enganche con error de GATT', async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeTrainer({ simulation: true });
      const realConnect = fake.device.gatt.connect;
      let calls = 0;
      fake.device.gatt.connect = async () => {
        calls++;
        if (calls === 1) throw new Error('GATT operation failed for unknown reason.');
        return realConnect();
      };
      vi.stubGlobal('navigator', { bluetooth: { requestDevice: async () => fake.device } });
      const trainer = new BleTrainerAdapter();
      const done = trainer.connect();
      await vi.advanceTimersByTimeAsync(2000);
      await done;
      expect(calls).toBe(2);
      expect(trainer.state).toBe('connected');
    } finally {
      vi.useRealTimers();
    }
  });

  it('si nunca engancha, explica que otro aparato tiene el rodillo', async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeTrainer({ simulation: true });
      fake.device.gatt.connect = async () => {
        throw new Error('GATT operation failed for unknown reason.');
      };
      vi.stubGlobal('navigator', { bluetooth: { requestDevice: async () => fake.device } });
      const trainer = new BleTrainerAdapter();
      const done = trainer.connect().catch((e: Error) => e);
      await vi.advanceTimersByTimeAsync(5000);
      const err = await done;
      expect((err as Error).message).toMatch(/otro aparato/);
      expect(trainer.state).toBe('error');
    } finally {
      vi.useRealTimers();
    }
  });
});

/** Tacx que solo habla FE-C: sin servicio FTMS, con el de Tacx. */
function fakeTacx() {
  const writes: number[][] = [];
  const tx = {
    properties: { write: true, writeWithoutResponse: true },
    async writeValueWithResponse(v: Uint8Array) {
      writes.push(Array.from(v));
    },
  };
  const rx = Object.assign(new EventTarget(), {
    value: null as DataView | null,
    async startNotifications() {
      return rx;
    },
  });
  const service = {
    async getCharacteristic(name: string) {
      return name.startsWith('6e40fec2') ? rx : tx;
    },
  };
  const notFound = () => Object.assign(new Error('No Services matching UUID found in Device.'), { name: 'NotFoundError' });
  const device = Object.assign(new EventTarget(), {
    name: 'Tacx Flux 12345',
    gatt: {
      async connect() {
        return {
          async getPrimaryService(uuid: string) {
            if (uuid === '6e40fec1-b5a3-f393-e0a9-e50e24dcca9e') return service;
            throw notFound();
          },
        };
      },
      disconnect() {},
    },
  });
  const send = (bytes: number[]) => {
    rx.value = new DataView(new Uint8Array(bytes).buffer);
    rx.dispatchEvent(new Event('characteristicvaluechanged'));
  };
  return { device, writes, send };
}

describe('BleTrainerAdapter con un Tacx FE-C', () => {
  it('lo busca también por el servicio de Tacx y por nombre', async () => {
    const fake = fakeTacx();
    let options: RequestDeviceOptions | null = null;
    vi.stubGlobal('navigator', {
      bluetooth: {
        requestDevice: async (o: RequestDeviceOptions) => {
          options = o;
          return fake.device;
        },
      },
    });
    const trainer = new BleTrainerAdapter();
    await trainer.connect();
    expect(options!.filters).toContainEqual({ services: ['6e40fec1-b5a3-f393-e0a9-e50e24dcca9e'] });
    expect(options!.filters).toContainEqual({ namePrefix: 'Tacx' });
    expect(options!.optionalServices).toContain('6e40fec1-b5a3-f393-e0a9-e50e24dcca9e');
    expect(trainer.state).toBe('connected');
    expect(trainer.protocol).toBe('fec');
  });

  it('manda ERG, calle y resistencia como pages FE-C y lee potencia y cadencia', async () => {
    const fake = fakeTacx();
    vi.stubGlobal('navigator', { bluetooth: { requestDevice: async () => fake.device } });
    const trainer = new BleTrainerAdapter();
    await trainer.connect();
    const pages = () => fake.writes.map((w) => w[4]);
    expect(pages()).toEqual([0x31]); // al enganchar: ERG con el objetivo actual
    trainer.setTarget(180);
    await flush();
    expect(fake.writes.at(-1)!.slice(10, 12)).toEqual([720 & 0xff, 720 >> 8]);
    trainer.setSimulation(2);
    await flush();
    trainer.setResistance(30);
    await flush();
    expect(pages()).toEqual([0x31, 0x31, 0x33, 0x30]);

    const readings: { power: number; cadence: number }[] = [];
    trainer.onReading((r) => readings.push(r));
    fake.send([0xa4, 0x09, 0x4e, 0x05, 0x19, 1, 88, 0, 0, 0xc8, 0x00, 0, 0]);
    expect(readings).toEqual([{ power: 200, cadence: 88 }]);
  });

  it('si no tiene FTMS ni FE-C, lo dice sin reintentar', async () => {
    const fake = fakeTacx();
    const notFound = () => Object.assign(new Error('No Services matching UUID found in Device.'), { name: 'NotFoundError' });
    let connects = 0;
    fake.device.gatt.connect = async () => {
      connects++;
      return { async getPrimaryService(): Promise<never> { throw notFound(); } } as never;
    };
    vi.stubGlobal('navigator', { bluetooth: { requestDevice: async () => fake.device } });
    const trainer = new BleTrainerAdapter();
    const err = await trainer.connect().catch((e: Error) => e);
    expect((err as Error).message).toMatch(/FTMS o Tacx FE-C/);
    expect(connects).toBe(1);
  });
});
