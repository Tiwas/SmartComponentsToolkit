"use strict";

const MODE_TIMED = "timed";
const MODE_FOLLOW = "follow";
const REBOOT_KEEP = "keep";
const REBOOT_OFF = "off";
const REBOOT_ON = "on";
const DEFAULT_MINUTES = 10;
const MAX_MINUTES = 24 * 60;
const MINUTE_MS = 60 * 1000;
const UNIT_MS = new Map([
  ["seconds", 1000],
  ["minutes", MINUTE_MS],
  ["hours", 60 * MINUTE_MS],
]);

/**
 * Capabilities a Virtual Motion device can follow, with the value that means
 * "in use": switched on, or open.
 */
const ACTIVE_VALUES = new Map([
  ["onoff", true],
  ["alarm_contact", true],
  ["garagedoor_closed", false],
]);

function baseCapabilityId(capabilityId) {
  return String(capabilityId).split(".")[0];
}

/**
 * VirtualMotionState - Decides whether a Virtual Motion device reports motion.
 *
 * Holds the running time, the manual hold and the last known value of every
 * followed source, without any Homey dependency. The device reads isActive()
 * and stores toJSON(), so a countdown survives an app restart.
 *
 * Source values are true (on/open), false (off/closed), null (missing) or
 * undefined (not read yet). Only a change from false to true is an event.
 *
 * Called by:
 *   - drivers/virtual-motion/device.js - Runtime state
 *   - drivers/virtual-motion/driver.js - Source support and time validation
 */
class VirtualMotionState {
  /**
   * @param {object} options - State options.
   * @param {string} options.mode - "timed" or "follow".
   * @param {number} options.durationMinutes - Active time after an event.
   * @param {object} [options.stored] - Result of an earlier toJSON(). A time more
   *   than 24 hours ahead can only come from a clock change and is shortened.
   * @param {string} [options.afterReboot] - "off" or "on" to replace the stored
   *   state when Homey was restarted, see resolveReboot(). Otherwise it is kept.
   * @param {function(): number} [options.now] - Clock in milliseconds.
   */
  constructor({ mode, durationMinutes, stored, afterReboot, now = () => Date.now() }) {
    this.now = now;
    this.sources = new Map();
    this.until = Number.isFinite(stored?.until)
      ? Math.min(stored.until, this.now() + MAX_MINUTES * MINUTE_MS)
      : null;
    this.held = stored?.held === true;
    this.ended = stored?.ended === true;
    this.pendingReboot = [REBOOT_OFF, REBOOT_ON].includes(afterReboot) ? afterReboot : REBOOT_KEEP;
    this.configure({ mode, durationMinutes });
  }

  /**
   * Check whether a capability can be followed.
   *
   * @param {string} capabilityId - Capability id, also a sub-capability.
   * @returns {boolean} True for supported capabilities.
   */
  static isSupportedCapability(capabilityId) {
    return ACTIVE_VALUES.has(baseCapabilityId(capabilityId));
  }

  /**
   * Translate a capability value to "in use" or not.
   *
   * @param {string} capabilityId - Capability id, also a sub-capability.
   * @param {unknown} value - Capability value.
   * @returns {boolean|null} Source value, or null when it is unknown.
   */
  static isSourceActive(capabilityId, value) {
    if (typeof value !== "boolean") return null;
    if (!VirtualMotionState.isSupportedCapability(capabilityId)) return null;
    return value === ACTIVE_VALUES.get(baseCapabilityId(capabilityId));
  }

  /**
   * Validate a time from a setting, Flow card or Flow tag.
   *
   * @param {unknown} value - Raw value.
   * @param {string} [unit] - "seconds", "minutes" or "hours".
   * @returns {number|null} Minutes above 0 and up to 24 hours, or null.
   */
  static parseMinutes(value, unit = "minutes") {
    const minutes = Number(value) * UNIT_MS.get(unit) / MINUTE_MS;
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > MAX_MINUTES) return null;
    return minutes;
  }

  /**
   * Apply the device settings. A time that is already running is not changed.
   *
   * @param {object} settings - Mode and duration.
   * @returns {void}
   */
  configure({ mode, durationMinutes }) {
    this.mode = mode === MODE_FOLLOW ? MODE_FOLLOW : MODE_TIMED;
    this.durationMinutes = VirtualMotionState.parseMinutes(durationMinutes) || DEFAULT_MINUTES;
  }

  /**
   * Apply the choice for a restart of Homey, once it is known whether that is
   * why the app started. Anything that started or ended the motion in the
   * meantime is newer than the restart and wins.
   *
   * @param {boolean} rebooted - False when only the app was restarted.
   * @returns {void}
   */
  resolveReboot(rebooted) {
    const choice = rebooted ? this.pendingReboot : REBOOT_KEEP;
    this.pendingReboot = REBOOT_KEEP;
    if (choice === REBOOT_OFF) this.end();
    if (choice === REBOOT_ON) {
      this.until = null;
      this.held = false;
      this.activateFor(this.durationMinutes);
    }
  }

  /**
   * Set which sources are followed. Known values of kept sources remain.
   *
   * end() applies to the sources that were on or unread at that time, so it is
   * forgotten when none of them is kept. Right after a restart there are no
   * sources to compare with, and the stored value remains.
   *
   * @param {string[]} keys - Source keys.
   * @returns {void}
   */
  setSourceKeys(keys) {
    const kept = keys.map(key => this.sources.get(key)).filter(Boolean);
    if (this.sources.size > 0 && !kept.some(source => source.active === true || source.active === undefined)) {
      this.ended = false;
    }
    this.sources = new Map(keys.map(key => [key, this.sources.get(key) || { active: undefined, updatedAt: 0 }]));
  }

  /**
   * Register the current value of a source, and react when it turned on.
   *
   * The first value, and the first value after a source was missing, is only a
   * baseline. An answer older than the known value, or without a time, is
   * ignored, so a slow API reply cannot undo a newer realtime event. An unknown
   * value, for example while the app of the source is starting, changes nothing.
   *
   * @param {string} key - Source key.
   * @param {boolean|null} active - Source value, or null when it is unknown.
   * @param {number} updatedAt - Time of the value in milliseconds, or zero.
   * @returns {void}
   */
  setSource(key, active, updatedAt) {
    const previous = this.sources.get(key);
    if (!previous || active === null || updatedAt < previous.updatedAt) return;
    this.sources.set(key, { active, updatedAt });

    if (previous.active === false && active === true) {
      this.pendingReboot = REBOOT_KEEP;
      this.ended = false;
      if (this.mode === MODE_TIMED) this.activateFor(this.durationMinutes);
      return;
    }
    this.forgetEndWhenAllOff();
  }

  /**
   * Register that a source no longer exists. It counts as off.
   *
   * @param {string} key - Source key.
   * @returns {void}
   */
  setSourceMissing(key) {
    if (!this.sources.has(key)) return;
    this.sources.set(key, { active: null, updatedAt: 0 });
    this.forgetEndWhenAllOff();
  }

  /**
   * @returns {void}
   */
  forgetEndWhenAllOff() {
    if (this.allSourcesKnown() && !this.anySourceActive()) this.ended = false;
  }

  /**
   * Start the time, without shortening a longer one that is already running.
   *
   * @param {number} minutes - Valid number of minutes.
   * @returns {void}
   */
  activateFor(minutes) {
    this.pendingReboot = REBOOT_KEEP;
    this.until = Math.max(this.now() + Math.round(minutes * MINUTE_MS), this.until || 0);
  }

  /**
   * Stay active until end() is called.
   *
   * @returns {void}
   */
  hold() {
    this.pendingReboot = REBOOT_KEEP;
    this.held = true;
  }

  /**
   * End the time and the hold. Sources that are on now, or have not been read
   * yet, are disregarded until one of them turns on again.
   *
   * @returns {void}
   */
  end() {
    this.pendingReboot = REBOOT_KEEP;
    this.until = null;
    this.held = false;
    this.ended = this.anySourceActive() || !this.allSourcesKnown();
  }

  /**
   * @returns {boolean} True when any followed source is on or open.
   */
  anySourceActive() {
    return [...this.sources.values()].some(source => source.active === true);
  }

  /**
   * @returns {boolean} True when every followed source has been read.
   */
  allSourcesKnown() {
    return [...this.sources.values()].every(source => source.active !== undefined);
  }

  /**
   * Tell whether an inactive result can be trusted. In follow mode it cannot
   * until every source has been read, for example while Homey is starting,
   * unless the motion was ended by hand. Nor can it while a restart of Homey
   * may still turn the motion on.
   *
   * @returns {boolean} True when isActive() is final.
   */
  isSettled() {
    if (this.pendingReboot === REBOOT_ON) return false;
    return this.mode !== MODE_FOLLOW || this.ended || this.allSourcesKnown();
  }

  /**
   * @returns {number} Milliseconds left, or zero when no time is running.
   */
  remainingMs() {
    return this.until === null ? 0 : Math.max(this.until - this.now(), 0);
  }

  /**
   * @returns {boolean} True when the device should report motion.
   */
  isActive() {
    if (this.held || this.remainingMs() > 0) return true;
    return this.mode === MODE_FOLLOW && !this.ended && this.anySourceActive();
  }

  /**
   * @returns {{until: number|null, held: boolean, ended: boolean}} State to store.
   */
  toJSON() {
    return {
      until: this.remainingMs() > 0 ? this.until : null,
      held: this.held,
      ended: this.ended,
    };
  }
}

VirtualMotionState.MODE_TIMED = MODE_TIMED;
VirtualMotionState.MODE_FOLLOW = MODE_FOLLOW;
VirtualMotionState.DEFAULT_MINUTES = DEFAULT_MINUTES;
VirtualMotionState.MAX_MINUTES = MAX_MINUTES;

module.exports = VirtualMotionState;
