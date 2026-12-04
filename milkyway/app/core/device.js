// Device profile: decides how much work the app does, so low-end phones stay smooth and high-end ones look sharp.
const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
const memory = navigator.deviceMemory || 4;
const cores = navigator.hardwareConcurrency || 4;
const coarsePointer = matchMedia('(pointer: coarse)');
const finePointer = matchMedia('(pointer: fine)');
const deviceListeners = new Set();

function readDeviceProfile() {
  const width = document.documentElement.clientWidth || innerWidth;
  const height = document.documentElement.clientHeight || innerHeight;
  const orientation = width >= height ? 'landscape' : 'portrait';
  const touch = Number(navigator.maxTouchPoints || 0) > 0 || coarsePointer.matches;
  const compactLandscapePhone = touch && orientation === 'landscape' && width < 900 && height < 520;
  const touchTablet = touch && !finePointer.matches && width < 1280;
  const tier = width < 720 || compactLandscapePhone
    ? 'phone'
    : width < 1100 || touchTablet
      ? 'tablet'
      : 'desktop';
  return { tier, orientation, touch, finePointer: finePointer.matches };
}

let profile = readDeviceProfile();

function updateDeviceProfile() {
  const next = readDeviceProfile();
  const previous = profile;
  profile = next;
  const root = document.documentElement;
  root.dataset.device = next.tier;
  root.dataset.orientation = next.orientation;
  root.dataset.input = next.touch ? 'touch' : 'pointer';
  root.classList.toggle('device-phone', next.tier === 'phone');
  root.classList.toggle('device-tablet', next.tier === 'tablet');
  root.classList.toggle('device-desktop', next.tier === 'desktop');
  root.classList.toggle('has-touch', next.touch);
  root.classList.toggle('has-fine-pointer', next.finePointer);

  if (previous.tier !== next.tier || previous.orientation !== next.orientation
    || previous.touch !== next.touch || previous.finePointer !== next.finePointer) {
    const detail = { ...next, previous };
    window.dispatchEvent(new CustomEvent('mw:devicechange', { detail }));
    deviceListeners.forEach(listener => listener(detail));
  }
}

export const device = {
  get tier() { return profile.tier; },
  get isPhone() { return profile.tier === 'phone'; },
  get isTablet() { return profile.tier === 'tablet'; },
  get isDesktop() { return profile.tier === 'desktop'; },
  get orientation() { return profile.orientation; },
  get touch() { return profile.touch; },
  get finePointer() { return profile.finePointer; },
  subscribe(listener) {
    deviceListeners.add(listener);
    return () => deviceListeners.delete(listener);
  },
  get saveData() { return Boolean(connection?.saveData) || /(^|-)2g$/.test(connection?.effectiveType || ''); },
  get slowNetwork() { return this.saveData || /^3g$/.test(connection?.effectiveType || '') || (connection?.downlink && connection.downlink < 1.5); },
  lowEnd: memory <= 2 || cores <= 4 && memory <= 3,
  reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
  /** Slides kept mounted on each side of the active one. */
  get windowRadius() { return this.lowEnd || this.saveData ? 1 : 2; },
  /** Image width to request for a full-screen slide. */
  get mediaWidth() {
    const dpr = Math.min(devicePixelRatio || 1, this.lowEnd || this.slowNetwork ? 1.5 : 2.5);
    return Math.min(1440, Math.ceil((innerWidth * dpr) / 120) * 120);
  },
};

updateDeviceProfile();
window.addEventListener('resize', updateDeviceProfile, { passive: true });
window.addEventListener('orientationchange', updateDeviceProfile, { passive: true });
window.visualViewport?.addEventListener('resize', updateDeviceProfile, { passive: true });
for (const query of [coarsePointer, finePointer]) {
  if (query.addEventListener) query.addEventListener('change', updateDeviceProfile);
  else query.addListener?.(updateDeviceProfile);
}

connection?.addEventListener?.('change', () => document.documentElement.toggleAttribute('data-save-data', device.saveData));
document.documentElement.toggleAttribute('data-low-end', device.lowEnd);
