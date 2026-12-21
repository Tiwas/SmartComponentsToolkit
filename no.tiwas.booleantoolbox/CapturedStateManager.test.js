const CapturedStateManager = require('./lib/CapturedStateManager');

function createManager() {
  CapturedStateManager.instance = null;
  const store = new Map();
  const homey = {
    settings: {
      get: jest.fn(key => store.get(key)),
      set: jest.fn((key, value) => store.set(key, value)),
      unset: jest.fn(key => store.delete(key)),
    },
  };
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return new CapturedStateManager(homey, logger);
}

afterEach(() => {
  CapturedStateManager.instance = null;
});

describe('CapturedStateManager named state import/export', () => {
  test('captures the active light mode when both temperature and color values are selected', async () => {
    const manager = createManager();
    const api = { devices: { getDevice: jest.fn().mockResolvedValue({
      capabilitiesObj: {
        light_temperature: { value: 0.35, setable: true },
        light_hue: { value: 0.65, setable: true },
        light_saturation: { value: 0.8, setable: true },
        light_mode: { value: 'temperature', setable: false },
      },
    }) } };

    const result = await manager.captureState('capture-device', 'Before motion', {
      items: [{
        device_id: 'light-1',
        device_name: 'Lamp',
        zone_name: 'Living room',
        capabilities: ['light_temperature', 'light_hue', 'light_saturation'],
      }],
    }, api);

    expect(result.state.zones['Living room'].items[0].capabilities).toEqual([
      { capability: 'light_temperature', value: 0.35 },
      { capability: 'light_hue', value: 0.65 },
      { capability: 'light_saturation', value: 0.8 },
      { capability: 'light_mode', value: 'temperature' },
    ]);
  });

  test.each([
    ['hierarchical', {
      captured_at: '2026-09-05T00:00:00.000Z',
      config: { default_delay: 250, ignore_errors: false },
      metadata: { source: 'backup', label: 'Evening' },
      zones: {
        LivingRoom: {
          config: { delay_between: 100 },
          items: [{
            id: 'light-1',
            name: 'Lamp',
            active: true,
            capabilities: [{ capability: 'onoff', value: true }, { capability: 'dim', value: 0.5 }],
          }],
        },
      },
    }],
    ['legacy flat', {
      captured_at: '2026-09-05T00:00:00.000Z',
      config: { default_delay: 250 },
      metadata: { source: 'legacy-backup' },
      values: { 'light-1': { onoff: true, dim: 0.5 } },
    }],
  ])('round-trips %s named states through export and import', (_format, state) => {
    const manager = createManager();
    const deviceId = 'capture-device';

    manager.setStateFromJson(deviceId, 'Evening', state);
    const exported = manager.exportNamedStates(deviceId);

    manager.cleanupDevice(deviceId);
    const result = manager.importNamedStates(deviceId, exported);

    expect(result).toEqual({ imported: 1, overwritten: 0, errors: [] });
    expect(manager.exportNamedStates(deviceId)).toEqual(exported);
  });

  test('rejects malformed hierarchical zone records during import', () => {
    const manager = createManager();

    const result = manager.importNamedStates('capture-device', {
      states: { Broken: { zones: { Kitchen: [] } } },
    });

    expect(result.imported).toBe(0);
    expect(result.errors).toEqual([{
      name: 'Broken',
      error: 'Invalid zone "Kitchen": expected object',
    }]);
    expect(manager.listStateNames('capture-device')).toEqual([]);
  });
});
