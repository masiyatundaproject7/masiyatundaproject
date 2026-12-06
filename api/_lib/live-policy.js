// Live room settings shared by the Live room API, the gift wallet and the LiveKit token gateway.
// Guest controls have typed columns; moderation and other settings remain in the compatibility JSON field.
import { isMissingColumn, isMissingSchema, isUuid } from './supa.js';

export const LIVE_DEFAULTS = Object.freeze({
  layout: 9, admission: 'approval', autoAcceptRequests: false, whoCanJoin: 'followers',
  layoutStyle: 'fullscreen', hostPosition: 'start', mobileLayout: 'stack', featuredId: null, order: [],
  comments: 'everyone', slowMode: 0, filterWords: [], filterLinks: false,
  giftsEnabled: true, likesEnabled: true, showViewerCount: true, allowRequests: true, showGuestSlots: false,
  mutedIds: [], blockedIds: [], invites: {}, pinned: null,
});

const ids = value => Array.isArray(value) ? [...new Set(value.filter(isUuid).map(id => id.toLowerCase()))].slice(0, 500) : [];

/** Fills defaults and drops malformed values so older rows (layout-only settings) keep working. */
export function normalizeLiveSettings(raw) {
  const value = { ...LIVE_DEFAULTS, ...(raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) };
  value.mutedIds = ids(value.mutedIds);
  value.blockedIds = ids(value.blockedIds);
  value.filterWords = Array.isArray(value.filterWords) ? value.filterWords.filter(word => typeof word === 'string' && word.trim()).slice(0, 50) : [];
  value.invites = value.invites && typeof value.invites === 'object' && !Array.isArray(value.invites) ? value.invites : {};
  value.admission = ['open', 'broadcast'].includes(value.admission) ? value.admission : 'approval';
  const hasAutoAccept = raw && typeof raw === 'object' && !Array.isArray(raw) && typeof raw.autoAcceptRequests === 'boolean';
  value.autoAcceptRequests = hasAutoAccept ? raw.autoAcceptRequests : value.admission === 'open';
  if (value.admission !== 'broadcast') value.admission = value.autoAcceptRequests ? 'open' : 'approval';
  const rawAudience = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw.whoCanJoin : null;
  value.whoCanJoin = ['everyone', 'followers', 'friends', 'gifters'].includes(rawAudience)
    ? rawAudience
    : value.admission === 'open' ? 'everyone' : 'followers';
  return value;
}

const unavailable = error => {
  const message = String(error?.message || '').toLowerCase();
  return (message.includes('mw_live_room_settings') && isMissingSchema(error))
    || error?.code === '42501'
    || [401, 403].includes(Number(error?.status))
    || /permission denied|insufficient privilege|row-level security/.test(message);
};

function settingsFromRow(row) {
  const value = { ...(row?.settings && typeof row.settings === 'object' && !Array.isArray(row.settings) ? row.settings : {}) };
  if (Number.isInteger(row?.guest_layout)) value.layout = row.guest_layout;
  if (typeof row?.auto_accept_requests === 'boolean') value.autoAcceptRequests = row.auto_accept_requests;
  if (typeof row?.who_can_join === 'string') value.whoCanJoin = row.who_can_join;
  return normalizeLiveSettings(value);
}

export async function loadLiveSettingsState(ctx, roomName) {
  const filter = `mw_live_room_settings?room_name=eq.${encodeURIComponent(roomName)}&`;
  try {
    const [row] = await ctx.rest(`${filter}select=settings,room_id,guest_layout,auto_accept_requests,who_can_join&limit=1`) || [];
    return { settings: settingsFromRow(row), available: true };
  } catch (error) {
    if (['room_id', 'guest_layout', 'auto_accept_requests', 'who_can_join'].some(column => isMissingColumn(error, column))) {
      try {
        const [row] = await ctx.rest(`${filter}select=settings&limit=1`) || [];
        return { settings: normalizeLiveSettings(row?.settings), available: true };
      } catch (legacyError) {
        if (unavailable(legacyError)) return { settings: normalizeLiveSettings(), available: false };
        throw legacyError;
      }
    }
    if (unavailable(error)) return { settings: normalizeLiveSettings(), available: false };
    throw error;
  }
}

export async function loadLiveSettings(ctx, roomName) {
  return (await loadLiveSettingsState(ctx, roomName)).settings;
}
