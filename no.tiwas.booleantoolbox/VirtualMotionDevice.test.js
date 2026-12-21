"use strict";

const fs = require("node:fs");
const path = require("node:path");

jest.mock("homey", () => ({
  Device: class {},
  Driver: class {},
}), { virtual: true });

jest.mock("./lib/Logger", () => class MockLogger {
  info() {}

  warn() {}

  error() {}

  debug() {}
});

const VirtualMotionDevice = require("./drivers/virtual-motion/device");
const VirtualMotionDriver = require("./drivers/virtual-motion/driver");
const VirtualMotionState = require("./lib/VirtualMotionState");

const MINUTE = 60 * 1000;
const START = new Date("2026-12-21T12:00:00Z").getTime();

function notFound() {
  return Object.assign(new Error("Not Found"), { statusCode: 404 });
}

/** Let promise chains that do not depend on a timer finish. */
async function settle() {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

function createTarget(id, value, options = {}) {
  const capabilityId = options.capabilityId || "onoff";
  const target = {
    id,
    name: options.name || id,
    zone: options.zone || "garage",
    listeners: [],
    instances: [],
    capabilitiesObj: {
      [capabilityId]: { id: capabilityId, value, type: "boolean", lastUpdated: new Date(START - MINUTE) },
      ...options.extraCapabilities,
    },
    makeCapabilityInstance: jest.fn((requested, listener) => {
      const onDestroy = [];
      const instance = {
        once: jest.fn((event, callback) => { if (event === "destroy") onDestroy.push(callback); }),
        destroy: jest.fn(() => onDestroy.splice(0).forEach(callback => callback())),
        lastChanged: null,
      };
      target.listeners.push(listener);
      target.instances.push(instance);
      return instance;
    }),
    emitValue: async (nextValue) => {
      target.capabilitiesObj[capabilityId] = {
        ...target.capabilitiesObj[capabilityId],
        value: nextValue,
        lastUpdated: new Date(Date.now()),
      };
      const instance = target.instances[target.instances.length - 1];
      instance.lastChanged = new Date(Date.now());
      target.listeners[target.listeners.length - 1](nextValue, instance);
      await settle();
    },
  };
  return target;
}

function createDevice({ sources, targets = {}, settings, store = {}, motion = false, api } = {}) {
  const device = new VirtualMotionDevice();
  const values = new Map([["alarm_motion", motion], ["alarm_config", false]]);
  const storeValues = {
    virtual_motion_config: {
      version: 1,
      sources: sources || [{ id: "light", name: "Light", zoneName: "Garage", capabilityId: "onoff" }],
    },
    ...store,
  };
  device.driver = { id: "virtual-motion" };
  device.targets = targets;
  device.getDeviceMock = jest.fn(async ({ id }) => {
    const target = device.targets[id];
    if (target instanceof Error) throw target;
    if (!target) throw notFound();
    return target;
  });
  device.getInfoMock = jest.fn(async () => ({ bootId: "boot-2" }));
  device.homey = {
    __: key => key,
    app: {
      ensureHomeyApi: jest.fn(api || (async () => ({
        devices: { getDevice: device.getDeviceMock },
        system: { getInfo: device.getInfoMock },
      }))),
    },
  };
  device.getSettings = jest.fn(() => ({ mode: "timed", duration_minutes: 10, ...settings }));
  device.getStoreValue = jest.fn(key => storeValues[key]);
  device.setStoreValue = jest.fn(async (key, value) => {
    storeValues[key] = value;
  });
  device.hasCapability = jest.fn(capabilityId => values.has(capabilityId));
  device.addCapability = jest.fn(async capabilityId => values.set(capabilityId, null));
  device.getCapabilityValue = jest.fn(capabilityId => values.get(capabilityId));
  device.motionHistory = [];
  device.setCapabilityValue = jest.fn(async (capabilityId, value) => {
    values.set(capabilityId, value);
    if (capabilityId === "alarm_motion") device.motionHistory.push(value);
  });
  device.values = values;
  device.storeValues = storeValues;
  return device;
}

const devices = [];

async function startDevice(options) {
  const device = createDevice(options);
  devices.push(device);
  await device.onInit();
  return device;
}

describe("VirtualMotionDevice", () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: START, doNotFake: ["setImmediate"] });
  });

  afterEach(async () => {
    await Promise.all(devices.splice(0).map(device => device.onDeleted()));
    jest.useRealTimers();
  });

  test("reports motion for the chosen time when a followed light is turned on", async () => {
    const light = createTarget("light", false);
    const device = await startDevice({ targets: { light } });
    expect(device.values.get("alarm_motion")).toBe(false);

    await light.emitValue(true);
    expect(device.values.get("alarm_motion")).toBe(true);

    await jest.advanceTimersByTimeAsync(10 * MINUTE - 1);
    expect(device.values.get("alarm_motion")).toBe(true);
    await jest.advanceTimersByTimeAsync(1);
    expect(device.values.get("alarm_motion")).toBe(false);
    expect(device.motionHistory).toEqual([true, false]);
  });

  test("a second event moves the end without switching motion off in between", async () => {
    const light = createTarget("light", false);
    const device = await startDevice({ targets: { light } });
    await light.emitValue(true);
    await jest.advanceTimersByTimeAsync(8 * MINUTE);
    await light.emitValue(false);
    await light.emitValue(true);
    await jest.advanceTimersByTimeAsync(8 * MINUTE);
    expect(device.values.get("alarm_motion")).toBe(true);
    await jest.advanceTimersByTimeAsync(2 * MINUTE);
    expect(device.motionHistory).toEqual([true, false]);
  });

  test("a light that is already on at startup does not report motion", async () => {
    const device = await startDevice({ targets: { light: createTarget("light", true) } });
    expect(device.motionHistory).toEqual([]);
  });

  test("an opened garage door counts as an event", async () => {
    const door = createTarget("door", true, { capabilityId: "garagedoor_closed" });
    const device = await startDevice({
      sources: [{ id: "door", name: "Door", capabilityId: "garagedoor_closed" }],
      targets: { door },
    });
    await door.emitValue(false);
    expect(device.values.get("alarm_motion")).toBe(true);
  });

  describe("restart", () => {
    test("continues a running countdown", async () => {
      const device = await startDevice({
        targets: { light: createTarget("light", true) },
        motion: true,
        store: { virtual_motion_state: { until: START + 3 * MINUTE, held: false, ended: false } },
      });
      expect(device.motionHistory).toEqual([]);
      await jest.advanceTimersByTimeAsync(3 * MINUTE);
      expect(device.motionHistory).toEqual([false]);
    });

    test("ends a countdown that expired while the app was stopped", async () => {
      const device = await startDevice({
        targets: { light: createTarget("light", true) },
        motion: true,
        store: { virtual_motion_state: { until: START - 1, held: false, ended: false } },
      });
      expect(device.values.get("alarm_motion")).toBe(false);
    });

    test("ends an expired countdown even when the Homey API does not answer", async () => {
      const device = createDevice({
        motion: true,
        api: () => new Promise(() => {}),
        store: { virtual_motion_state: { until: START - 1, held: false, ended: false } },
      });
      devices.push(device);
      device.onInit();
      await settle();
      expect(device.values.get("alarm_motion")).toBe(false);
    });

    test("follow mode does not switch motion off while the sources are unread", async () => {
      let apiReady = false;
      const light = createTarget("light", true);
      const device = await startDevice({
        targets: { light },
        motion: true,
        settings: { mode: "follow" },
        api: async () => {
          if (!apiReady) throw new Error("not ready");
          return { devices: { getDevice: async () => light }, system: { getInfo: async () => ({ bootId: "boot-2" }) } };
        },
      });
      expect(device.motionHistory).toEqual([]);
      expect(device.values.get("alarm_config")).toBe(true);

      apiReady = true;
      await jest.advanceTimersByTimeAsync(30 * 1000);
      expect(device.motionHistory).toEqual([]);
      expect(device.values.get("alarm_config")).toBe(false);
      await light.emitValue(false);
      expect(device.motionHistory).toEqual([false]);
    });

    test("follow mode keeps the motion for ten minutes at most when a source stays unread", async () => {
      const device = await startDevice({
        targets: { light: new Error("timeout") },
        motion: true,
        settings: { mode: "follow" },
      });
      await jest.advanceTimersByTimeAsync(10 * MINUTE - 1);
      expect(device.motionHistory).toEqual([]);
      await jest.advanceTimersByTimeAsync(1);
      expect(device.motionHistory).toEqual([false]);
    });

    describe("of Homey itself", () => {
      const rebooted = { virtual_motion_boot_id: "boot-1" };
      const held = { virtual_motion_state: { until: null, held: true, ended: false } };

      test("off ends the motion, and only once", async () => {
        const device = await startDevice({
          sources: [], motion: true, settings: { after_reboot: "off" }, store: { ...rebooted, ...held },
        });
        expect(device.motionHistory).toEqual([false]);
        expect(device.storeValues.virtual_motion_boot_id).toBe("boot-2");
      });

      test("on activates for the configured time", async () => {
        const device = await startDevice({ sources: [], settings: { after_reboot: "on" }, store: rebooted });
        expect(device.motionHistory).toEqual([true]);
        await jest.advanceTimersByTimeAsync(10 * MINUTE);
        expect(device.motionHistory).toEqual([true, false]);
      });

      test("on does not switch the motion off and on again when a countdown had expired", async () => {
        const device = await startDevice({
          sources: [],
          motion: true,
          settings: { after_reboot: "on" },
          store: { ...rebooted, virtual_motion_state: { until: START - 1, held: false, ended: false } },
        });
        expect(device.motionHistory).toEqual([]);
      });

      test.each([["keep", rebooted], ["off", { virtual_motion_boot_id: "boot-2" }], ["off", {}]])(
        "%s with %p leaves the hold on",
        async (choice, boot) => {
          const device = await startDevice({
            sources: [], motion: true, settings: { after_reboot: choice }, store: { ...boot, ...held },
          });
          expect(device.motionHistory).toEqual([]);
          expect(device.storeValues.virtual_motion_boot_id).toBe("boot-2");
        },
      );

      test("tries again when Homey does not answer yet, but a card that was run meanwhile wins", async () => {
        const options = { sources: [], settings: { after_reboot: "on" }, store: rebooted };
        const start = async () => {
          const device = createDevice(options);
          devices.push(device);
          device.getInfoMock.mockRejectedValueOnce(new Error("not ready"));
          await device.onInit();
          return device;
        };
        const device = await start();
        expect(device.motionHistory).toEqual([]);
        await jest.advanceTimersByTimeAsync(30 * 1000);
        expect(device.motionHistory).toEqual([true]);

        const ended = await start();
        await ended.end();
        await jest.advanceTimersByTimeAsync(30 * 1000);
        expect(ended.motionHistory).not.toContain(true);
        expect(ended.storeValues.virtual_motion_boot_id).toBe("boot-2");
      });

      test("a Homey without a boot id behaves as keep and is not asked again", async () => {
        const device = createDevice({
          sources: [], motion: true, settings: { after_reboot: "off" }, store: { ...rebooted, ...held },
        });
        devices.push(device);
        device.getInfoMock.mockResolvedValue({});
        await device.onInit();
        await jest.advanceTimersByTimeAsync(5 * MINUTE);
        expect(device.motionHistory).toEqual([]);
        expect(device.getInfoMock).toHaveBeenCalledTimes(1);
      });
    });

    test("stores the countdown", async () => {
      const light = createTarget("light", false);
      const device = await startDevice({ targets: { light } });
      await light.emitValue(true);
      expect(device.storeValues.virtual_motion_state)
        .toEqual({ until: START + 10 * MINUTE, held: false, ended: false });
    });
  });

  describe("cards", () => {
    test("activate, hold and end", async () => {
      const device = await startDevice({ sources: [] });
      await device.activateFor(5);
      expect(device.values.get("alarm_motion")).toBe(true);
      await device.hold();
      await jest.advanceTimersByTimeAsync(60 * MINUTE);
      expect(device.values.get("alarm_motion")).toBe(true);
      await device.end();
      expect(device.motionHistory).toEqual([true, false]);
    });

    test("cards at the same moment end in the state of the last one", async () => {
      const device = await startDevice({ sources: [] });
      await Promise.all([device.activateFor(5), device.hold(), device.end()]);
      expect(device.values.get("alarm_motion")).toBe(false);
      await Promise.all([device.end(), device.activateFor(5)]);
      expect(device.values.get("alarm_motion")).toBe(true);
    });

    test("a failed capability update fails the card, and the next card works", async () => {
      const device = await startDevice({ sources: [] });
      device.setCapabilityValue.mockRejectedValueOnce(new Error("busy"));
      await expect(device.hold()).rejects.toThrow("busy");
      await device.hold();
      expect(device.values.get("alarm_motion")).toBe(true);
    });

    test("a failed save does not lose the end of the countdown", async () => {
      const device = await startDevice({ sources: [] });
      device.setStoreValue.mockRejectedValueOnce(new Error("storage busy"));
      await expect(device.activateFor(5)).rejects.toThrow("storage busy");
      expect(device.values.get("alarm_motion")).toBe(true);
      await jest.advanceTimersByTimeAsync(5 * MINUTE);
      expect(device.values.get("alarm_motion")).toBe(false);
    });

    test("a failed save does not extend a time shorter than the retry", async () => {
      const device = await startDevice({ sources: [] });
      device.setStoreValue.mockRejectedValueOnce(new Error("storage busy"));
      await expect(device.activateFor(1 / 6)).rejects.toThrow("storage busy");
      await jest.advanceTimersByTimeAsync(10 * 1000);
      expect(device.values.get("alarm_motion")).toBe(false);
    });

    test("end works in follow mode before the sources have been read", async () => {
      const device = await startDevice({
        motion: true,
        settings: { mode: "follow" },
        api: async () => {
          throw new Error("not ready");
        },
      });
      await device.end();
      expect(device.motionHistory).toEqual([false]);
    });

    test("a device without sources asks Homey only once, about the restart", async () => {
      const device = await startDevice({ sources: [] });
      await jest.advanceTimersByTimeAsync(20 * MINUTE);
      expect(device.homey.app.ensureHomeyApi).toHaveBeenCalledTimes(1);
      expect(device.getInfoMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("sources", () => {
    test("a deleted source ends follow mode and raises the source alarm", async () => {
      const light = createTarget("light", true);
      const device = await startDevice({ targets: { light }, settings: { mode: "follow" } });
      expect(device.values.get("alarm_motion")).toBe(true);

      device.targets = {};
      await jest.advanceTimersByTimeAsync(5 * MINUTE);
      expect(device.values.get("alarm_motion")).toBe(false);
      expect(device.values.get("alarm_config")).toBe(true);
      expect(light.instances[0].destroy).toHaveBeenCalled();
    });

    test("a short read failure keeps the last value", async () => {
      const light = createTarget("light", true);
      const device = await startDevice({ targets: { light }, settings: { mode: "follow" } });
      device.targets = { light: new Error("timeout") };
      await jest.advanceTimersByTimeAsync(5 * MINUTE);
      expect(device.motionHistory).toEqual([true]);
      expect(light.instances[0].destroy).not.toHaveBeenCalled();
    });

    test("a name lookup failure is a short failure, not a deleted source", async () => {
      const light = createTarget("light", true);
      const device = await startDevice({ targets: { light }, settings: { mode: "follow" } });
      device.targets = { light: new Error("getaddrinfo ENOTFOUND homey.local") };
      await jest.advanceTimersByTimeAsync(5 * MINUTE);
      expect(device.motionHistory).toEqual([true]);
      expect(light.instances[0].destroy).not.toHaveBeenCalled();
    });

    test("motion ends in follow mode although another source cannot be read", async () => {
      const light = createTarget("light", false);
      const device = await startDevice({
        sources: ["light", "lamp"].map(id => ({ id, name: id, capabilityId: "onoff" })),
        targets: { light, lamp: new Error("timeout") },
        settings: { mode: "follow" },
      });
      await light.emitValue(true);
      await light.emitValue(false);
      expect(device.motionHistory).toEqual([true, false]);

      await device.activateFor(1);
      await jest.advanceTimersByTimeAsync(MINUTE);
      expect(device.motionHistory).toEqual([true, false, true, false]);
    });

    test("a source deleted in Homey ends follow mode at once", async () => {
      const light = createTarget("light", true);
      const device = await startDevice({ targets: { light }, settings: { mode: "follow" } });
      device.targets = {};
      light.instances[0].destroy();
      await jest.advanceTimersByTimeAsync(1000);
      expect(device.values.get("alarm_motion")).toBe(false);
      expect(device.values.get("alarm_config")).toBe(true);
    });

    test("a source whose app is still starting is read again soon, not treated as deleted", async () => {
      const starting = { id: "light", ready: false, capabilitiesObj: {} };
      const device = await startDevice({
        targets: { light: starting },
        motion: true,
        settings: { mode: "follow" },
      });
      expect(device.motionHistory).toEqual([]);

      device.targets = { light: createTarget("light", true) };
      await jest.advanceTimersByTimeAsync(30 * 1000);
      expect(device.motionHistory).toEqual([]);
      expect(device.values.get("alarm_config")).toBe(false);
    });

    test("a source without a value after a restart is read again soon, not treated as off", async () => {
      const light = createTarget("light", null);
      const device = await startDevice({ targets: { light }, motion: true, settings: { mode: "follow" } });
      expect(device.motionHistory).toEqual([]);
      expect(device.values.get("alarm_config")).toBe(true);

      light.capabilitiesObj.onoff = { value: true, lastUpdated: new Date(Date.now()) };
      await jest.advanceTimersByTimeAsync(30 * 1000);
      expect(device.motionHistory).toEqual([]);
      expect(device.values.get("alarm_config")).toBe(false);
    });

    test("the first value of such a source is received at once", async () => {
      const light = createTarget("light", null);
      const device = await startDevice({ targets: { light }, motion: true, settings: { mode: "follow" } });
      await light.emitValue(false);
      expect(device.motionHistory).toEqual([false]);
    });

    test("a missed realtime event is picked up by the periodic refresh", async () => {
      const light = createTarget("light", false);
      const device = await startDevice({ targets: { light } });
      light.capabilitiesObj.onoff = { value: true, lastUpdated: new Date(START + MINUTE) };
      await jest.advanceTimersByTimeAsync(5 * MINUTE);
      expect(device.values.get("alarm_motion")).toBe(true);
      expect(device.getDeviceMock).toHaveBeenLastCalledWith({ id: "light", $cache: false });
    });

    test("listens once per source, also after several refreshes", async () => {
      const light = createTarget("light", false);
      await startDevice({ targets: { light } });
      await jest.advanceTimersByTimeAsync(20 * MINUTE);
      expect(light.makeCapabilityInstance).toHaveBeenCalledTimes(1);
    });

    test("updateSources replaces the listeners and stores the new list", async () => {
      const light = createTarget("light", false);
      const lamp = createTarget("lamp", false);
      const device = await startDevice({ targets: { light, lamp } });
      const next = [{ id: "lamp", name: "Lamp", zoneName: "Garage", capabilityId: "onoff" }];
      await device.updateSources(next);

      expect(light.instances[0].destroy).toHaveBeenCalled();
      expect(device.storeValues.virtual_motion_config).toEqual({ version: 1, sources: next });
      await lamp.emitValue(true);
      expect(device.values.get("alarm_motion")).toBe(true);
    });

    test("a refresh that finishes after updateSources does not restore the old listener", async () => {
      const light = createTarget("light", false);
      const lamp = createTarget("lamp", false);
      const device = await startDevice({ targets: { light, lamp } });
      device.destroySourceListener("light|onoff");
      light.makeCapabilityInstance.mockClear();

      let release;
      device.getDeviceMock.mockImplementationOnce(() => new Promise(resolve => {
        release = () => resolve(light);
      }));
      const lateRefresh = device.refreshSources();
      await settle();
      await device.updateSources([{ id: "lamp", name: "Lamp", capabilityId: "onoff" }]);
      release();
      await lateRefresh;
      expect(light.makeCapabilityInstance).not.toHaveBeenCalled();
    });

    test("deleting the device stops the timers and listeners", async () => {
      const light = createTarget("light", false);
      const device = await startDevice({ targets: { light } });
      await light.emitValue(true);
      await device.onDeleted();
      device.setCapabilityValue.mockClear();
      await jest.advanceTimersByTimeAsync(20 * MINUTE);
      expect(device.setCapabilityValue).not.toHaveBeenCalled();
      expect(light.instances[0].destroy).toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  test("changing to follow mode takes effect at once", async () => {
    const device = await startDevice({ targets: { light: createTarget("light", true) } });
    expect(device.values.get("alarm_motion")).toBe(false);
    await device.onSettings({ newSettings: { mode: "follow", duration_minutes: 10 }, changedKeys: ["mode"] });
    expect(device.values.get("alarm_motion")).toBe(true);
  });

  test("an invalid time in the settings is rejected without changing anything", async () => {
    const device = await startDevice({ targets: { light: createTarget("light", true) } });
    await expect(device.onSettings({ newSettings: { mode: "follow", duration_minutes: 0 } }))
      .rejects.toThrow("virtual_motion.invalid_minutes");
    expect(device.state.mode).toBe("timed");
    expect(device.values.get("alarm_motion")).toBe(false);
  });

  test("settings are saved although Homey is busy, and take effect at the next try", async () => {
    const device = await startDevice({ targets: { light: createTarget("light", true) } });
    device.setCapabilityValue.mockRejectedValueOnce(new Error("busy"));
    await device.onSettings({ newSettings: { mode: "follow", duration_minutes: 10 } });
    await jest.advanceTimersByTimeAsync(30 * 1000);
    expect(device.values.get("alarm_motion")).toBe(true);
  });
});

describe("VirtualMotionDriver", () => {
  function createDriver() {
    const cards = new Map();
    const light = createTarget("light", false, { name: "Ceiling light" });
    const devicesById = {
      light,
      door: createTarget("door", false, { name: "Back door", capabilityId: "alarm_contact" }),
      plug: createTarget("plug", false, {
        name: "Double plug",
        zone: "attic",
        capabilityId: "onoff.1",
        extraCapabilities: { "onoff.2": { id: "onoff.2", value: true, title: "Right" } },
      }),
      sensor: createTarget("sensor", 21, { capabilityId: "measure_temperature" }),
    };
    const driver = new VirtualMotionDriver();
    driver.id = "virtual-motion";
    driver.homey = {
      __: key => key,
      i18n: { getLanguage: () => "en" },
      app: {
        ensureHomeyApi: jest.fn(async () => ({
          devices: { getDevices: async () => devicesById },
          zones: { getZones: async () => ({ garage: { name: "Garage" }, attic: { name: "Attic" } }) },
        })),
      },
      flow: {
        getActionCard: jest.fn(id => ({ registerRunListener: listener => cards.set(id, listener) })),
      },
    };
    return { driver, cards, devicesById };
  }

  function createSession() {
    const handlers = {};
    return { handlers, setHandler: (event, handler) => { handlers[event] = handler; } };
  }

  test("offers lights, switches and doors sorted by zone and name", async () => {
    const { driver } = createDriver();
    const candidates = await driver.getSourceCandidates();
    expect(candidates.map(item => [item.key, item.zoneName, item.name])).toEqual([
      ["plug|onoff.1", "Attic", "Double plug (onoff.1)"],
      ["plug|onoff.2", "Attic", "Double plug (Right)"],
      ["door|alarm_contact", "Garage", "Back door"],
      ["light|onoff", "Garage", "Ceiling light"],
    ]);
  });

  test("skips capabilities that cannot be read, and shows the id of a device without a name", async () => {
    const { driver, devicesById } = createDriver();
    devicesById.light.capabilitiesObj.onoff.getable = false;
    devicesById.door.name = null;
    const candidates = await driver.getSourceCandidates();
    expect(candidates.map(item => item.key)).not.toContain("light|onoff");
    expect(candidates.find(item => item.key === "door|alarm_contact").name).toBe("door");
  });

  test("the cards control the device and reject an invalid time", async () => {
    const { driver, cards } = createDriver();
    await driver.onInit();
    const device = { activateFor: jest.fn(), hold: jest.fn(), end: jest.fn() };

    const activate = cards.get("virtual_motion_activate_for");
    await activate({ device, amount: 30, unit: "seconds" });
    await activate({ device, amount: 5, unit: "minutes" });
    await activate({ device, amount: 2, unit: "hours" });
    await cards.get("virtual_motion_hold")({ device });
    await cards.get("virtual_motion_end")({ device });
    expect(device.activateFor.mock.calls).toEqual([[0.5], [5], [120]]);
    expect(device.hold).toHaveBeenCalledTimes(1);
    expect(device.end).toHaveBeenCalledTimes(1);

    await expect(activate({ device, amount: 0, unit: "minutes" })).rejects.toThrow("virtual_motion.invalid_minutes");
    await expect(activate({ device, amount: 25, unit: "hours" })).rejects.toThrow("virtual_motion.invalid_minutes");
  });

  test("pairing creates a device with settings and sources", async () => {
    const { driver } = createDriver();
    await driver.onInit();
    const session = createSession();
    await driver.onPair(session);

    const state = await session.handlers.get_state();
    expect(state.repair).toBe(false);
    expect(state.selected).toEqual([]);
    const device = await session.handlers.create_device({
      name: " Garage motion ",
      mode: "timed",
      minutes: "15",
      selected: ["light|onoff"],
    });
    expect(device).toMatchObject({
      name: "Garage motion",
      settings: { mode: "timed", duration_minutes: 15 },
      store: {
        virtual_motion_config: {
          version: 1,
          sources: [{ id: "light", name: "Ceiling light", zoneName: "Garage", capabilityId: "onoff" }],
        },
      },
    });
    expect(device.data.id).toMatch(/^virtual-motion-/);
  });

  test("pairing works without sources and rejects missing names and invalid times", async () => {
    const { driver } = createDriver();
    await driver.onInit();
    const session = createSession();
    await driver.onPair(session);
    await session.handlers.get_state();
    const create = data => session.handlers.create_device({ name: "X", mode: "timed", minutes: 10, selected: [], ...data });

    expect((await create({})).store.virtual_motion_config.sources).toEqual([]);
    expect((await create({ mode: "follow", minutes: "" })).settings)
      .toEqual({ mode: "follow", duration_minutes: 10 });
    await expect(create({ name: " " })).rejects.toThrow("virtual_motion.name_required");
    await expect(create({ minutes: 0 })).rejects.toThrow("virtual_motion.invalid_minutes");
    await expect(create({ selected: ["gone|onoff"] })).rejects.toThrow("virtual_motion.source_unavailable");
  });

  test("repair lists a missing source and keeps it until it is unticked", async () => {
    const { driver } = createDriver();
    await driver.onInit();
    const gone = { id: "gone", name: "Old lamp", zoneName: "Garage", capabilityId: "onoff" };
    const device = { getName: () => "Garage", getSources: () => [gone], updateSources: jest.fn() };
    const session = createSession();
    await driver.onRepair(session, device);

    const state = await session.handlers.get_state();
    expect(state.repair).toBe(true);
    expect(state.selected).toEqual(["gone|onoff"]);
    expect(state.candidates[0]).toMatchObject({ key: "gone|onoff", name: "Old lamp", missing: true });

    await session.handlers.save_sources({ selected: ["gone|onoff", "door|alarm_contact"] });
    expect(device.updateSources).toHaveBeenCalledWith([
      gone,
      { id: "door", name: "Back door", zoneName: "Garage", capabilityId: "alarm_contact" },
    ]);
  });
});

describe("Virtual Motion files", () => {
  const read = file => fs.readFileSync(path.join(__dirname, file), "utf8");
  const manifest = JSON.parse(read("drivers/virtual-motion/driver.compose.json"));
  const settings = JSON.parse(read("drivers/virtual-motion/driver.settings.compose.json"));
  const languages = fs.readdirSync(path.join(__dirname, "locales")).map(file => path.basename(file, ".json"));

  test("exposes the capability Homey uses for zone activity", () => {
    expect(manifest.capabilities).toContain("alarm_motion");
    expect(manifest.capabilitiesOptions?.alarm_motion?.zoneActivity).not.toBe(false);
  });

  test("is timed for ten minutes by default", () => {
    const defaults = Object.fromEntries(settings.map(setting => [setting.id, setting.value]));
    expect(defaults).toEqual({ mode: "timed", duration_minutes: 10, after_reboot: "keep" });
    expect(settings.find(setting => setting.id === "after_reboot").values.map(value => value.id))
      .toEqual(["keep", "off", "on"]);
  });

  test("the pairing and repair pages are identical", () => {
    expect(read("drivers/virtual-motion/repair/configure.html"))
      .toBe(read("drivers/virtual-motion/pair/configure.html"));
  });

  test("every text used by the page and the driver exists in every language", () => {
    const page = read("drivers/virtual-motion/pair/configure.html");
    const code = read("drivers/virtual-motion/driver.js") + read("drivers/virtual-motion/device.js");
    const keys = new Set([
      ...[...page.matchAll(/["'](pair\.virtual_motion\.\w+)["']/g)].map(match => match[1]),
      ...[...code.matchAll(/__\("(virtual_motion\.\w+)"\)/g)].map(match => match[1]),
    ]);
    expect(keys.size).toBeGreaterThan(10);

    const missing = languages.flatMap(language => {
      const locale = JSON.parse(read(`locales/${language}.json`));
      return [...keys]
        .filter(key => !key.split(".").reduce((value, part) => value?.[part], locale))
        .map(key => `${language}: ${key}`);
    });
    expect(missing).toEqual([]);
  });

  test("the timed card offers every unit the code understands", () => {
    const card = JSON.parse(read(".homeycompose/flow/actions/virtual_motion_activate_for.json"));
    const units = card.args.find(arg => arg.name === "unit").values.map(value => value.id);
    expect(units).toEqual(["seconds", "minutes", "hours"]);
    units.forEach(unit => expect(VirtualMotionState.parseMinutes(1, unit)).not.toBeNull());
    Object.values(card.titleFormatted).forEach(text => expect(text).toMatch(/\[\[amount\]\] \[\[unit\]\]/));
  });

  test("the driver, settings and cards are translated to every language", () => {
    const cards = ["activate_for", "hold", "end"].map(name => (
      JSON.parse(read(`.homeycompose/flow/actions/virtual_motion_${name}.json`))
    ));
    const texts = [
      manifest.name,
      ...settings.flatMap(setting => [setting.label, setting.hint, ...(setting.values || []).map(value => value.label)]),
      ...cards.flatMap(card => [card.title, card.titleFormatted, card.hint]),
      ...cards.flatMap(card => card.args.flatMap(arg => [arg.title, ...(arg.values || []).map(value => value.label)])),
    ].filter(Boolean);
    texts.forEach(text => expect(Object.keys(text).sort()).toEqual([...languages].sort()));
  });
});
