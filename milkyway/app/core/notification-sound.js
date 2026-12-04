let context = null;
let unlocking = false;
const TONE_KEY = 'mw_notification_tone';
export const NOTIFICATION_TONES = Object.freeze(['classic', 'galaxy']);

export function getNotificationTone() {
  try {
    const saved = localStorage.getItem(TONE_KEY);
    return NOTIFICATION_TONES.includes(saved) ? saved : 'classic';
  } catch (error) {
    console.warn('[notifications] Saved sound preference could not be read.', error);
    return 'classic';
  }
}

export function setNotificationTone(tone) {
  if (!NOTIFICATION_TONES.includes(tone)) throw new Error('Unsupported notification tone.');
  try { localStorage.setItem(TONE_KEY, tone); }
  catch (error) {
    console.warn('[notifications] Sound preference could not be saved.', error);
    throw error;
  }
  return tone;
}

export async function unlockNotificationSound() {
  const AudioContext = window.AudioContext || window.webkitAudioContext;
  if (!AudioContext) return false;
  try {
    if (!context) context = new AudioContext();
    if (context.state !== 'running') await context.resume();
    return context.state === 'running';
  } catch (error) {
    console.info('[notifications] Message sound is blocked until audio is enabled.', error);
    return false;
  }
}

export async function playMessageAlert(tone = getNotificationTone()) {
  if (!NOTIFICATION_TONES.includes(tone)) throw new Error('Unsupported notification tone.');
  if (!await unlockNotificationSound()) return false;
  const now = context.currentTime;
  const notes = tone === 'galaxy'
    ? [[523.25, 0, 0.18], [659.25, 0.12, 0.2], [783.99, 0.24, 0.22], [1046.5, 0.38, 0.32]]
    : [[660, 0, 0.22]];
  for (const [frequency, delay, duration] of notes) {
    const start = now + delay;
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = 'sine';
    oscillator.frequency.value = frequency;
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(tone === 'galaxy' ? 0.055 : 0.09, start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start(start);
    oscillator.stop(start + duration + 0.01);
  }
  return true;
}

function primeFromGesture() {
  if (unlocking) return;
  unlocking = true;
  void unlockNotificationSound().finally(() => { unlocking = false; });
}

if (typeof document !== 'undefined') {
  document.addEventListener('pointerdown', primeFromGesture, { passive: true });
  document.addEventListener('keydown', primeFromGesture);
}
