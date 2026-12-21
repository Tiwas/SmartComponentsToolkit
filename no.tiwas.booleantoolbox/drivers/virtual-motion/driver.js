"use strict";

const Homey = require("homey");
const Logger = require("../../lib/Logger");
const VirtualMotionState = require("../../lib/VirtualMotionState");

/**
 * VirtualMotionDriver - Pairs Virtual Motion devices and runs their cards.
 *
 * Pairing and repair share one page. It lists every light, switch and door
 * that can be followed; following none is allowed for devices that are only
 * controlled from Flows.
 *
 * Called by:
 *   - Homey runtime - Driver initialization, pairing and repair sessions
 *   - pair/configure.html and repair/configure.html - Session handlers
 */
module.exports = class VirtualMotionDriver extends Homey.Driver {
  /**
   * @returns {Promise<void>} Resolves after the Flow cards are registered.
   */
  async onInit() {
    this.logger = new Logger(this, `Driver: ${this.id}`);
    this.registerFlowCards();
    this.logger.info("Virtual Motion driver initialized");
  }

  /**
   * @returns {void}
   */
  registerFlowCards() {
    this.homey.flow.getActionCard("virtual_motion_activate_for")
      .registerRunListener(async args => args.device.activateFor(this.requireMinutes(args.amount, args.unit)));
    this.homey.flow.getActionCard("virtual_motion_hold")
      .registerRunListener(async args => args.device.hold());
    this.homey.flow.getActionCard("virtual_motion_end")
      .registerRunListener(async args => args.device.end());
  }

  /**
   * @param {unknown} value - Time from a card or the pairing page.
   * @param {string} [unit] - "seconds", "minutes" or "hours". Minutes by default.
   * @returns {number} Valid minutes.
   * @throws {Error} When the value is not above 0 and at most 24 hours.
   */
  requireMinutes(value, unit) {
    const minutes = VirtualMotionState.parseMinutes(value, unit);
    if (minutes === null) throw new Error(this.homey.__("virtual_motion.invalid_minutes"));
    return minutes;
  }

  /**
   * @param {unknown} value - String or localization object.
   * @param {string} fallback - Fallback value.
   * @returns {string} Localized string.
   */
  localizeValue(value, fallback) {
    if (!value || typeof value !== "object") return String(value || fallback);
    return String(value[this.homey.i18n.getLanguage()] || value.en || fallback);
  }

  /**
   * List every capability that can be followed. A capability that cannot be
   * read, such as the switch of a send-only remote, never tells when it is on.
   *
   * @returns {Promise<object[]>} Candidates sorted by zone and name.
   */
  async getSourceCandidates() {
    const api = await this.homey.app.ensureHomeyApi();
    const [devices, zones] = await Promise.all([
      api.devices.getDevices(),
      api.zones.getZones(),
    ]);

    return Object.values(devices || {}).flatMap(device => {
      const capabilities = Object.entries(device?.capabilitiesObj || {})
        .filter(([capabilityId, capability]) => (
          capability?.getable !== false && VirtualMotionState.isSupportedCapability(capabilityId)
        ));
      const deviceName = String(device?.name || device?.id);
      return capabilities.map(([capabilityId, capability]) => ({
        key: `${device.id}|${capabilityId}`,
        id: device.id,
        capabilityId,
        // Name the capability only when a device has several to choose from.
        name: capabilities.length > 1
          ? `${deviceName} (${this.localizeValue(capability?.title, capabilityId)})`
          : deviceName,
        zoneName: zones?.[device.zone]?.name || "",
      }));
    }).sort((left, right) => (
      left.zoneName.localeCompare(right.zoneName) || left.name.localeCompare(right.name)
    ));
  }

  /**
   * Turn the ticked rows into the sources a device stores.
   *
   * @param {object[]} candidates - Rows the page was given.
   * @param {unknown} selected - Ticked keys.
   * @returns {object[]} Sources.
   */
  selectSources(candidates, selected) {
    return (Array.isArray(selected) ? selected : []).map(key => {
      const candidate = candidates.find(item => item.key === key);
      if (!candidate) throw new Error(this.homey.__("virtual_motion.source_unavailable"));
      const { id, name, zoneName, capabilityId } = candidate;
      return { id, name, zoneName, capabilityId };
    });
  }

  /**
   * @param {object} session - Homey pairing session.
   * @returns {Promise<void>} Resolves after handlers are registered.
   */
  async onPair(session) {
    let candidates = [];

    session.setHandler("get_state", async () => {
      candidates = await this.getSourceCandidates();
      return { repair: false, candidates, selected: [] };
    });

    session.setHandler("create_device", async (data = {}) => {
      const name = String(data.name || "").trim();
      if (!name) throw new Error(this.homey.__("virtual_motion.name_required"));
      const mode = data.mode === VirtualMotionState.MODE_FOLLOW
        ? VirtualMotionState.MODE_FOLLOW
        : VirtualMotionState.MODE_TIMED;
      // The page hides the minutes in follow mode, so they cannot be corrected there.
      const minutes = mode === VirtualMotionState.MODE_FOLLOW
        ? VirtualMotionState.parseMinutes(data.minutes) || VirtualMotionState.DEFAULT_MINUTES
        : this.requireMinutes(data.minutes);
      return {
        name,
        data: { id: `virtual-motion-${Date.now()}-${Math.random().toString(16).slice(2)}` },
        settings: { mode, duration_minutes: minutes },
        store: {
          virtual_motion_config: {
            version: 1,
            sources: this.selectSources(candidates, data.selected),
          },
        },
      };
    });
  }

  /**
   * Change the followed devices. Devices that no longer exist stay listed, so
   * they are only removed when the user unticks them.
   *
   * @param {object} session - Homey repair session.
   * @param {object} device - Virtual Motion device.
   * @returns {Promise<void>} Resolves after handlers are registered.
   */
  async onRepair(session, device) {
    let candidates = [];

    session.setHandler("get_state", async () => {
      const available = await this.getSourceCandidates();
      const current = device.getSources()
        .map(source => ({ ...source, key: `${source.id}|${source.capabilityId}` }));
      const missing = current
        .filter(source => !available.some(item => item.key === source.key))
        .map(source => ({ ...source, missing: true }));
      candidates = [...missing, ...available];
      return { repair: true, candidates, selected: current.map(source => source.key) };
    });

    session.setHandler("save_sources", async (data = {}) => {
      await device.updateSources(this.selectSources(candidates, data.selected));
      return true;
    });
  }
};
