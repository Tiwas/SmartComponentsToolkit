"use strict";

const VirtualMotionState = require("./lib/VirtualMotionState");

const MINUTE = 60 * 1000;

function createState(options = {}) {
  const clock = { time: options.time || 1_000_000 };
  const state = new VirtualMotionState({
    mode: options.mode || "timed",
    durationMinutes: options.durationMinutes || 10,
    stored: options.stored,
    afterReboot: options.afterReboot,
    now: () => clock.time,
  });
  state.setSourceKeys(options.keys || ["light"]);
  return { state, clock };
}

describe("VirtualMotionState", () => {
  describe("isSourceActive", () => {
    test.each([
      ["onoff", true, true],
      ["onoff", false, false],
      ["onoff.output1", true, true],
      ["alarm_contact", true, true],
      ["alarm_contact", false, false],
      ["garagedoor_closed", false, true],
      ["garagedoor_closed", true, false],
      ["onoff", null, null],
      ["garagedoor_closed", undefined, null],
      ["dim", true, null],
    ])("%s = %s gives %s", (capabilityId, value, expected) => {
      expect(VirtualMotionState.isSourceActive(capabilityId, value)).toBe(expected);
    });
  });

  test.each([
    [1, 1],
    ["15", 15],
    [0.5, 0.5],
    [1440, 1440],
    [0, null],
    [-5, null],
    [1441, null],
    ["", null],
    [null, null],
    [undefined, null],
    ["abc", null],
    [Infinity, null],
  ])("parseMinutes(%p) gives %p", (value, expected) => {
    expect(VirtualMotionState.parseMinutes(value)).toBe(expected);
  });

  test.each([
    [90, "seconds", 1.5],
    [86400, "seconds", 1440],
    [86401, "seconds", null],
    ["5", "minutes", 5],
    [0.5, "hours", 30],
    [24, "hours", 1440],
    [25, "hours", null],
    [0, "hours", null],
    [5, "days", null],
  ])("parseMinutes(%p, %p) gives %p", (value, unit, expected) => {
    expect(VirtualMotionState.parseMinutes(value, unit)).toBe(expected);
  });

  describe("timed mode", () => {
    test("does not activate for a source that is already on at startup", () => {
      const { state } = createState();
      state.setSource("light", true, 1);
      expect(state.isActive()).toBe(false);
    });

    test("activates for the configured time when a source turns on", () => {
      const { state, clock } = createState();
      state.setSource("light", false, 1);
      state.setSource("light", true, 2);
      expect(state.isActive()).toBe(true);
      expect(state.remainingMs()).toBe(10 * MINUTE);

      clock.time += 10 * MINUTE - 1;
      expect(state.isActive()).toBe(true);
      clock.time += 1;
      expect(state.isActive()).toBe(false);
      expect(state.remainingMs()).toBe(0);
    });

    test("keeps running when the source turns off", () => {
      const { state } = createState();
      state.setSource("light", false, 1);
      state.setSource("light", true, 2);
      state.setSource("light", false, 3);
      expect(state.isActive()).toBe(true);
    });

    test("a new event restarts the time, a repeated value does not", () => {
      const { state, clock } = createState({ keys: ["light", "door"] });
      state.setSource("light", false, 1);
      state.setSource("door", false, 1);
      state.setSource("light", true, 2);

      clock.time += 6 * MINUTE;
      state.setSource("light", true, 3);
      expect(state.remainingMs()).toBe(4 * MINUTE);
      state.setSource("door", true, 4);
      expect(state.remainingMs()).toBe(10 * MINUTE);
    });

    test("ignores a late answer that is older than the known value", () => {
      const { state } = createState();
      state.setSource("light", false, 100);
      state.setSource("light", true, 200);
      state.end();
      state.setSource("light", false, 100);
      state.setSource("light", true, 200);
      expect(state.isActive()).toBe(false);
    });

    test("a missing source that returns switched on is a new baseline", () => {
      const { state } = createState();
      state.setSource("light", false, 1);
      state.setSourceMissing("light");
      state.setSource("light", true, 2);
      expect(state.isActive()).toBe(false);
    });

    test("an unknown value keeps the last known value", () => {
      const { state } = createState({ mode: "follow" });
      state.setSource("light", null, 1);
      expect(state.isSettled()).toBe(false);
      state.setSource("light", true, 2);
      state.setSource("light", null, 3);
      expect(state.isActive()).toBe(true);
    });

    test("an answer without a time cannot undo a newer event", () => {
      const { state } = createState({ mode: "follow" });
      state.setSource("light", false, 0);
      state.setSource("light", true, 200);
      state.setSource("light", false, 0);
      expect(state.isActive()).toBe(true);
    });
  });

  describe("cards", () => {
    test("activateFor never shortens a longer time that is running", () => {
      const { state, clock } = createState();
      state.activateFor(60);
      state.activateFor(5);
      expect(state.remainingMs()).toBe(60 * MINUTE);
      clock.time += 30 * MINUTE;
      state.activateFor(45);
      expect(state.remainingMs()).toBe(45 * MINUTE);
    });

    test("activateFor accepts parts of a minute", () => {
      const { state } = createState();
      state.activateFor(VirtualMotionState.parseMinutes(10, "seconds"));
      expect(state.remainingMs()).toBe(10 * 1000);
    });

    test("hold outlasts a running time until end", () => {
      const { state, clock } = createState();
      state.activateFor(5);
      state.hold();
      clock.time += 24 * 60 * MINUTE;
      expect(state.isActive()).toBe(true);
      state.end();
      expect(state.isActive()).toBe(false);
      expect(state.remainingMs()).toBe(0);
    });

    test("end clears the time, and the next event starts it again", () => {
      const { state } = createState();
      state.setSource("light", false, 1);
      state.setSource("light", true, 2);
      state.end();
      expect(state.isActive()).toBe(false);
      state.setSource("light", false, 3);
      state.setSource("light", true, 4);
      expect(state.isActive()).toBe(true);
    });
  });

  describe("follow mode", () => {
    test("is active while any source is on", () => {
      const { state } = createState({ mode: "follow", keys: ["light", "door"] });
      state.setSource("light", true, 1);
      state.setSource("door", false, 1);
      expect(state.isActive()).toBe(true);
      state.setSource("door", true, 2);
      state.setSource("light", false, 3);
      expect(state.isActive()).toBe(true);
      state.setSource("door", false, 4);
      expect(state.isActive()).toBe(false);
    });

    test("end lasts until a source is turned on again", () => {
      const { state } = createState({ mode: "follow", keys: ["light", "door"] });
      state.setSource("light", true, 1);
      state.setSource("door", false, 1);
      state.end();
      expect(state.isActive()).toBe(false);
      state.setSource("door", true, 2);
      expect(state.isActive()).toBe(true);
    });

    test("end is forgotten once every source is off", () => {
      const { state } = createState({ mode: "follow" });
      state.setSource("light", true, 1);
      state.end();
      state.setSource("light", false, 2);
      expect(state.toJSON().ended).toBe(false);
    });

    test("a timed card can outlast the sources", () => {
      const { state, clock } = createState({ mode: "follow" });
      state.setSource("light", true, 1);
      state.activateFor(5);
      state.setSource("light", false, 2);
      expect(state.isActive()).toBe(true);
      clock.time += 5 * MINUTE;
      expect(state.isActive()).toBe(false);
    });

    test("is not settled until every source has been read", () => {
      const { state } = createState({ mode: "follow", keys: ["light", "door"] });
      expect(state.isSettled()).toBe(false);
      state.setSource("light", false, 1);
      expect(state.isSettled()).toBe(false);
      state.setSourceMissing("door");
      expect(state.isSettled()).toBe(true);
    });

    test("end is final even when the sources have not been read yet", () => {
      const { state } = createState({ mode: "follow" });
      state.end();
      expect(state.isSettled()).toBe(true);
      state.setSource("light", true, 1);
      expect(state.isActive()).toBe(false);
      state.setSource("light", false, 2);
      state.setSource("light", true, 3);
      expect(state.isActive()).toBe(true);
    });

    test("timed mode is always settled", () => {
      expect(createState().state.isSettled()).toBe(true);
    });
  });

  describe("configuration changes", () => {
    test("a new duration applies to the next event, not the running one", () => {
      const { state } = createState();
      state.setSource("light", false, 1);
      state.setSource("light", true, 2);
      state.configure({ mode: "timed", durationMinutes: 30 });
      expect(state.remainingMs()).toBe(10 * MINUTE);
      state.setSource("light", false, 3);
      state.setSource("light", true, 4);
      expect(state.remainingMs()).toBe(30 * MINUTE);
    });

    test("invalid configuration falls back to the defaults", () => {
      const { state } = createState();
      state.configure({ mode: "something", durationMinutes: 0 });
      expect(state.mode).toBe("timed");
      expect(state.durationMinutes).toBe(10);
    });

    test("removed sources no longer keep the zone active", () => {
      const { state } = createState({ mode: "follow", keys: ["light", "door"] });
      state.setSource("light", true, 1);
      state.setSource("door", false, 1);
      state.setSourceKeys(["door"]);
      expect(state.isActive()).toBe(false);
      state.setSource("light", true, 2);
      expect(state.isActive()).toBe(false);
    });

    test("end is forgotten when the sources it applied to are removed", () => {
      const { state } = createState({ mode: "follow", keys: ["light"] });
      state.setSource("light", true, 1);
      state.end();
      state.setSourceKeys(["light", "door"]);
      expect(state.toJSON().ended).toBe(true);

      state.setSourceKeys(["lamp"]);
      state.setSource("lamp", true, 2);
      expect(state.isActive()).toBe(true);

      state.end();
      state.setSourceKeys([]);
      expect(state.toJSON().ended).toBe(false);
    });

    test("kept sources keep their known value", () => {
      const { state } = createState({ keys: ["light"] });
      state.setSource("light", false, 1);
      state.setSourceKeys(["light", "door"]);
      state.setSource("light", true, 2);
      expect(state.isActive()).toBe(true);
    });
  });

  describe("restart", () => {
    test("restores a running time and a hold", () => {
      const { state, clock } = createState();
      state.activateFor(10);
      const stored = JSON.parse(JSON.stringify(state));

      const restored = createState({ stored, time: clock.time + 4 * MINUTE }).state;
      expect(restored.remainingMs()).toBe(6 * MINUTE);

      state.hold();
      expect(createState({ stored: state.toJSON() }).state.isActive()).toBe(true);
    });

    test("does not revive a time that expired while the app was stopped", () => {
      const { state, clock } = createState();
      state.activateFor(10);
      const restored = createState({
        stored: state.toJSON(),
        time: clock.time + 11 * MINUTE,
      }).state;
      expect(restored.isActive()).toBe(false);
      expect(restored.toJSON()).toEqual({ until: null, held: false, ended: false });
    });

    test("an ended follow survives the restart while another source is still unread", () => {
      const { state } = createState({ mode: "follow", keys: ["light", "door"] });
      state.setSource("light", true, 1);
      state.setSource("door", false, 1);
      state.end();

      const restored = createState({
        mode: "follow",
        keys: ["light", "door"],
        stored: state.toJSON(),
      }).state;
      restored.setSource("door", false, 1);
      restored.setSource("light", true, 1);
      expect(restored.isActive()).toBe(false);
    });

    describe("of Homey itself", () => {
      const running = { until: 1_000_000 + 60 * MINUTE, held: true, ended: false };

      test.each(["keep", undefined, "something"])("%p continues where it was", (afterReboot) => {
        const { state } = createState({ stored: running, afterReboot });
        state.resolveReboot(true);
        expect(state.toJSON()).toEqual(running);
      });

      test("off clears the time and the hold", () => {
        const { state } = createState({ stored: running, afterReboot: "off" });
        expect(state.isActive()).toBe(true);
        state.resolveReboot(true);
        expect(state.isActive()).toBe(false);
      });

      test("off disregards a followed light that is on until it is turned on again", () => {
        const { state } = createState({ mode: "follow", afterReboot: "off" });
        state.resolveReboot(true);
        state.setSource("light", true, 1);
        expect(state.isActive()).toBe(false);
        state.setSource("light", false, 2);
        state.setSource("light", true, 3);
        expect(state.isActive()).toBe(true);
      });

      test("on is active for the configured time, also instead of an earlier hold", () => {
        const { state, clock } = createState({ stored: running, afterReboot: "on" });
        state.resolveReboot(true);
        expect(state.remainingMs()).toBe(10 * MINUTE);
        clock.time += 10 * MINUTE;
        expect(state.isActive()).toBe(false);
      });

      test.each(["off", "on"])("%s does nothing when only the app was restarted", (afterReboot) => {
        const { state } = createState({ stored: running, afterReboot });
        state.resolveReboot(false);
        state.resolveReboot(true);
        expect(state.toJSON()).toEqual(running);
      });

      test("on is not settled before it is known whether Homey was restarted", () => {
        const { state } = createState({ afterReboot: "on" });
        expect(state.isSettled()).toBe(false);
        state.resolveReboot(false);
        expect(state.isSettled()).toBe(true);
      });

      test.each([
        ["activateFor", state => state.activateFor(5), true],
        ["hold", state => state.hold(), true],
        ["end", state => state.end(), false],
      ])("%s before the restart is known wins over the setting", (name, action, expected) => {
        ["off", "on"].forEach(afterReboot => {
          const { state } = createState({ afterReboot });
          action(state);
          const before = state.toJSON();
          state.resolveReboot(true);
          expect(state.toJSON()).toEqual(before);
          expect(state.isActive()).toBe(expected);
        });
      });

      test("a light turned on before the restart is known wins over off", () => {
        const { state } = createState({ mode: "follow", afterReboot: "off" });
        state.setSource("light", false, 1);
        state.setSource("light", true, 2);
        state.resolveReboot(true);
        expect(state.isActive()).toBe(true);
      });
    });

    test("caps a stored time that lies unreasonably far ahead after a clock change", () => {
      const { state, clock } = createState({
        stored: { until: Number.MAX_SAFE_INTEGER, held: false, ended: false },
      });
      expect(state.remainingMs()).toBe(1440 * MINUTE);
      clock.time += 1440 * MINUTE;
      expect(state.isActive()).toBe(false);
    });

    test.each([null, undefined, "x", 5, { until: "soon", held: "yes" }])(
      "ignores invalid stored data %p",
      (stored) => {
        expect(createState({ stored }).state.isActive()).toBe(false);
      },
    );
  });
});
