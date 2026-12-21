"use strict";

const Homey = require("homey");
const Logger = require("../../lib/Logger");
const VirtualMotionState = require("../../lib/VirtualMotionState");

const CONFIG_KEY = "virtual_motion_config";
const STATE_KEY = "virtual_motion_state";
const BOOT_KEY = "virtual_motion_boot_id";
const REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const RETRY_INTERVAL_MS = 30 * 1000;
const DESTROYED_REFRESH_MS = 1000;
const STARTUP_GRACE_MS = 10 * 60 * 1000;

/**
 * VirtualMotionDevice - A motion sensor without hardware.
 *
 * Homey marks a zone as active when a device in it reports alarm_motion. This
 * device reports motion when a Flow card asks for it, or when a followed
 * light, switch or door is turned on or opened. VirtualMotionState decides
 * when motion starts and ends; this class connects it to Homey.
 *
 * Source values are read at startup, updated by realtime listeners, and
 * refreshed periodically to recover from missed events and restarted sources.
 *
 * Called by:
 *   - Homey runtime - Device lifecycle and settings
 *   - driver.js - Flow cards and repair
 *   - Homey API capability instances - Realtime source updates
 */
module.exports = class VirtualMotionDevice extends Homey.Device {
  /**
   * Restore the stored state, then connect the followed sources.
   *
   * @returns {Promise<void>} Resolves after the first source refresh.
   */
  async onInit() {
    this.logger = new Logger(this, `Device: ${this.driver.id}`);
    this._isDeleting = false;
    this.sourceListeners = new Map();
    this.sourceRevision = 0;
    this.applyQueue = Promise.resolve();
    // Motion from before the restart may be right although no source has been
    // read yet. It is kept until that is known, but not for ever.
    this.keepMotionUntil = Date.now() + STARTUP_GRACE_MS;
    this.sources = this.getStoreValue(CONFIG_KEY)?.sources || [];

    const settings = this.getSettings();
    this.state = new VirtualMotionState({
      mode: settings.mode,
      durationMinutes: settings.duration_minutes,
      stored: this.getStoreValue(STATE_KEY),
      afterReboot: settings.after_reboot,
    });
    this.state.setSourceKeys(this.sources.map(source => this.getSourceKey(source)));

    // A countdown that expired while the app was stopped must end now, also
    // when the Homey API needs time to start.
    await this.applyInBackground();
    await this.checkReboot();
    await this.refreshSources();
    this.logger.info(`Virtual Motion initialized with ${this.sources.length} sources`);
  }

  /**
   * Find out whether Homey itself was restarted since the last time, and apply
   * the user's choice for that. An app update keeps the boot id, so it changes
   * nothing. Homey may need time to answer after a restart: then try again.
   *
   * @returns {Promise<void>} Always resolves.
   */
  async checkReboot() {
    try {
      const api = await this.homey.app.ensureHomeyApi();
      const bootId = (await api.system.getInfo())?.bootId;
      if (this._isDeleting) return;
      if (!bootId) this.logger.warn("Homey has no boot id, so a restart cannot be recognised");

      const previous = this.getStoreValue(BOOT_KEY);
      this.state.resolveReboot(Boolean(bootId && previous) && bootId !== previous);
      await this.applyInBackground();
      if (bootId && bootId !== previous) await this.setStoreValue(BOOT_KEY, bootId);
    } catch (error) {
      if (this._isDeleting) return;
      this.logger.warn(`Could not check whether Homey was restarted: ${error.message}`);
      clearTimeout(this.rebootTimer);
      this.rebootTimer = setTimeout(() => this.checkReboot(), RETRY_INTERVAL_MS);
    }
  }

  /**
   * @param {object} source - Followed source.
   * @returns {string} Unique key for one capability of one device.
   */
  getSourceKey(source) {
    return `${source.id}|${source.capabilityId}`;
  }

  /**
   * @returns {object[]} The followed sources.
   */
  getSources() {
    return this.sources.map(source => ({ ...source }));
  }

  /**
   * Read every source, create missing listeners and plan the next refresh.
   *
   * A source that no longer exists counts as off. A source that could not be
   * read keeps its last value, so a short failure does not end the motion.
   *
   * @returns {Promise<void>} Resolves after the state has been applied.
   */
  async refreshSources() {
    const revision = this.sourceRevision;
    const isCurrent = () => !this._isDeleting && revision === this.sourceRevision;
    let hasMissing = false;
    let hasFailed = false;

    await Promise.all(this.sources.map(async source => {
      const key = this.getSourceKey(source);
      try {
        const api = await this.homey.app.ensureHomeyApi();
        const targetDevice = await api.devices.getDevice({ id: source.id, $cache: false });
        if (!isCurrent()) return;
        const capability = targetDevice?.capabilitiesObj?.[source.capabilityId];
        if (!capability && targetDevice?.ready === false) {
          throw new Error("The device is still starting");
        }
        if (!capability) {
          throw Object.assign(new Error("Device or capability not found"), { statusCode: 404 });
        }
        const active = VirtualMotionState.isSourceActive(source.capabilityId, capability.value);
        this.state.setSource(key, active, this.toTimestamp(capability.lastUpdated));
        this.addSourceListener(source, targetDevice);
        if (active === null) throw new Error("The value is not known yet");
      } catch (error) {
        if (!isCurrent()) return;
        // Homey answers "Not Found". ENOTFOUND is a failed name lookup.
        if (error?.statusCode === 404 || /\bnot[\s_]found\b/i.test(error?.message || "")) {
          hasMissing = true;
          this.destroySourceListener(key);
          this.state.setSourceMissing(key);
        } else {
          hasFailed = true;
        }
        this.logger.warn(`Followed device '${source.name || source.id}' is unavailable: ${error.message}`);
      }
    }));
    if (!isCurrent()) return;

    await this.setCapabilityIfChanged("alarm_config", hasMissing || hasFailed)
      .catch(error => this.logger.warn(`Could not set the source alarm: ${error.message}`));
    await this.applyInBackground();
    if (isCurrent()) this.scheduleRefresh(hasFailed ? RETRY_INTERVAL_MS : REFRESH_INTERVAL_MS);
  }

  /**
   * Plan the next source refresh. A device without sources needs none.
   *
   * @param {number} delay - Milliseconds.
   * @returns {void}
   */
  scheduleRefresh(delay) {
    clearTimeout(this.refreshTimer);
    if (this.sources.length === 0) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshSources().catch(error => {
        this.logger.error(`Source refresh failed: ${error.message}`);
        if (!this._isDeleting) this.scheduleRefresh(RETRY_INTERVAL_MS);
      });
    }, delay);
  }

  /**
   * @param {unknown} value - Date, ISO string or null.
   * @returns {number} Milliseconds, or zero when absent.
   */
  toTimestamp(value) {
    return value ? new Date(value).getTime() || 0 : 0;
  }

  /**
   * Listen for realtime changes of one source, once. When Homey destroys the
   * listener because the source was deleted, all sources are read again.
   *
   * @param {object} source - Followed source.
   * @param {object} targetDevice - Homey API device.
   * @returns {void}
   */
  addSourceListener(source, targetDevice) {
    const key = this.getSourceKey(source);
    if (this.sourceListeners.has(key)) return;
    const listener = targetDevice.makeCapabilityInstance(source.capabilityId, (value, instance) => {
      if (this._isDeleting || this.sourceListeners.get(key) !== listener) return;
      this.state.setSource(
        key,
        VirtualMotionState.isSourceActive(source.capabilityId, value),
        this.toTimestamp(instance?.lastChanged) || Date.now(),
      );
      this.applyInBackground();
    });
    listener.once?.("destroy", () => {
      if (this._isDeleting || this.sourceListeners.get(key) !== listener) return;
      this.sourceListeners.delete(key);
      this.scheduleRefresh(DESTROYED_REFRESH_MS);
    });
    this.sourceListeners.set(key, listener);
  }

  /**
   * @param {string} key - Source key.
   * @returns {void}
   */
  destroySourceListener(key) {
    const listener = this.sourceListeners.get(key);
    if (!listener) return;
    this.sourceListeners.delete(key);
    try {
      listener.destroy();
    } catch (error) {
      this.logger.debug(`Could not destroy listener for ${key}: ${error.message}`);
    }
  }

  /**
   * Replace the followed sources, from the repair page.
   *
   * @param {object[]} sources - New sources.
   * @returns {Promise<void>} Resolves after the new sources have been read.
   */
  async updateSources(sources) {
    await this.setStoreValue(CONFIG_KEY, { version: 1, sources });
    this.sourceRevision += 1;
    clearTimeout(this.refreshTimer);
    this.sources = sources;

    const keys = sources.map(source => this.getSourceKey(source));
    [...this.sourceListeners.keys()]
      .filter(key => !keys.includes(key))
      .forEach(key => this.destroySourceListener(key));
    this.state.setSourceKeys(keys);
    await this.refreshSources();
  }

  /**
   * Flow card: report motion for a set time.
   *
   * @param {number} minutes - Valid number of minutes.
   * @returns {Promise<void>} Resolves after the capability is updated.
   */
  async activateFor(minutes) {
    this.state.activateFor(minutes);
    await this.apply();
  }

  /**
   * Flow card: report motion until end() is called.
   *
   * @returns {Promise<void>} Resolves after the capability is updated.
   */
  async hold() {
    this.state.hold();
    await this.apply();
  }

  /**
   * Flow card: stop reporting motion.
   *
   * @returns {Promise<void>} Resolves after the capability is updated.
   */
  async end() {
    this.state.end();
    await this.apply();
  }

  /**
   * Update capability, storage and timer, one call at a time. A failed update
   * is tried again, so a countdown always ends.
   *
   * @returns {Promise<void>} Rejects when Homey could not be updated.
   */
  apply() {
    const result = this.applyQueue.then(() => this.applyNow());
    this.applyQueue = result.catch(() => {
      this.scheduleApply(Math.min(this.state.remainingMs() || RETRY_INTERVAL_MS, RETRY_INTERVAL_MS));
    });
    return result;
  }

  /**
   * Apply without a caller that can handle an error: log it.
   *
   * @returns {Promise<void>} Always resolves.
   */
  async applyInBackground() {
    try {
      await this.apply();
    } catch (error) {
      if (this._isDeleting) return;
      this.logger.error(`Could not update the motion alarm: ${error.message}`);
    }
  }

  /**
   * @returns {Promise<void>} Resolves when Homey matches the current state.
   */
  async applyNow() {
    if (this._isDeleting) return;
    clearTimeout(this.applyTimer);
    const active = this.state.isActive();
    if (active || this.state.isSettled()) this.keepMotionUntil = 0;
    const keepMs = Math.max(this.keepMotionUntil - Date.now(), 0);
    if (keepMs === 0) await this.setCapabilityIfChanged("alarm_motion", active);

    const nextState = this.state.toJSON();
    if (JSON.stringify(nextState) !== JSON.stringify(this.getStoreValue(STATE_KEY))) {
      await this.setStoreValue(STATE_KEY, nextState);
    }
    const delay = this.state.remainingMs() || keepMs;
    if (delay > 0) this.scheduleApply(delay);
  }

  /**
   * @param {number} delay - Milliseconds until the state is applied again.
   * @returns {void}
   */
  scheduleApply(delay) {
    clearTimeout(this.applyTimer);
    if (this._isDeleting) return;
    this.applyTimer = setTimeout(() => this.applyInBackground(), delay);
  }

  /**
   * @param {string} capabilityId - Capability id.
   * @param {boolean} value - New value.
   * @returns {Promise<void>} Resolves after the update, if one was needed.
   */
  async setCapabilityIfChanged(capabilityId, value) {
    if (this.getCapabilityValue(capabilityId) === value) return;
    await this.setCapabilityValue(capabilityId, value);
  }

  /**
   * Apply changed settings. A time that is already running is not changed.
   *
   * Homey keeps the old settings when this rejects, so only an invalid time may
   * do that. A failed update of the alarm is tried again with the new settings.
   *
   * @param {object} event - Homey settings event.
   * @returns {Promise<void>} Resolves after the state has been applied.
   * @throws {Error} When the time is not above 0 and at most 24 hours.
   */
  async onSettings({ newSettings }) {
    if (VirtualMotionState.parseMinutes(newSettings.duration_minutes) === null) {
      throw new Error(this.homey.__("virtual_motion.invalid_minutes"));
    }
    this.state.configure({
      mode: newSettings.mode,
      durationMinutes: newSettings.duration_minutes,
    });
    await this.applyInBackground();
  }

  /**
   * Stop timers and listeners.
   *
   * @returns {void}
   */
  stop() {
    this._isDeleting = true;
    clearTimeout(this.refreshTimer);
    clearTimeout(this.applyTimer);
    clearTimeout(this.rebootTimer);
    [...(this.sourceListeners?.keys() || [])].forEach(key => this.destroySourceListener(key));
  }

  async onUninit() {
    this.stop();
  }

  async onDeleted() {
    this.stop();
    this.logger.info("Virtual Motion deleted and listeners cleaned up");
  }
};
