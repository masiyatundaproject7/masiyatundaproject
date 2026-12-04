// Live sessions directory: cached list, kept fresh by Supabase Realtime (postgres changes) with a slow poll fallback.
import { config } from '../config.js';
import { api, rest, auth, isMissingColumn, supabase } from '../core/net.js';
import { resource } from '../core/sync.js';
import { profiles } from './profiles.js';

export const isLiveSession = row => typeof row?.is_live === 'boolean'
  ? row.is_live
  : String(row?.status || '').toLowerCase() === 'live';

export const liveOwnerId = row => String(row?.host_id || row?.created_by || row?.host?.id || '');
export const isOwnedLive = (row, userId = auth.userId) => Boolean(userId && liveOwnerId(row) === String(userId));

export async function withLiveStatusFallback(primary, fallback) {
  const result = await primary();
  return result?.error && isMissingColumn(result.error, 'is_live') ? fallback() : result;
}

async function writeLiveSession(path, options) {
  let requestPath = path;
  const body = { ...(options.body || {}) };
  let statusFallback = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await rest(requestPath, { ...options, body });
    } catch (error) {
      if ('host_name' in body && isMissingColumn(error, 'host_name')) {
        delete body.host_name;
        continue;
      }
      if ('status' in body && isMissingColumn(error, 'status')) {
        if (statusFallback) throw error;
        delete body.status;
        continue;
      }
      if ('is_live' in body && isMissingColumn(error, 'is_live')) {
        statusFallback = true;
        body.status = body.is_live ? 'live' : 'ended';
        delete body.is_live;
        requestPath = requestPath.replace(/([?&])is_live=eq\.true(?=&|$)/, '$1status=eq.live');
        continue;
      }
      throw error;
    }
  }
  throw new Error('Live session update could not be completed.');
}

async function liveRows() {
  const result = await api(`${config.api.liveRoom}?action=lives`, { timeout: 9000 });
  if (!Array.isArray(result?.sessions)) throw new Error('The active LIVE directory is unavailable.');
  return result.sessions;
}

async function fetchLives() {
  const rows = await liveRows();
  const following = await profiles.loadFollowing();
  const seenRooms = new Set(), seenHosts = new Set();
  const visible = rows.filter(row => {
    const hostId = liveOwnerId(row);
    if (!row.room_name || !hostId || seenRooms.has(row.room_name) || seenHosts.has(hostId)) return false;
    if (row.scope === 'followers' && hostId !== auth.userId && !following.has(hostId)) return false;
    seenRooms.add(row.room_name); seenHosts.add(hostId);
    return true;
  });
  const hosts = await profiles.many(visible.map(liveOwnerId));
  return visible.map(row => {
    const hostId = liveOwnerId(row);
    const profile = hosts.get(hostId);
    const hostName = String(row.host_name || '').trim();
    return {
      id: row.id, room: row.room_name, title: row.title || '', startedAt: row.started_at,
      viewerCount: row.viewer_count == null || !Number.isFinite(Number(row.viewer_count)) ? null : Number(row.viewer_count),
      mode: /audio/.test(row.room_name) ? 'audio' : 'video',
      host: { id: hostId, name: hostName || profile?.name || profile?.username || 'MilkyWay', avatar: profile?.avatar || '' },
    };
  });
}

export const lives = resource('live:list', fetchLives, { maxAge: 10_000 });

let channel = null;
let poll = 0;
let debounce = 0;
/** Starts realtime updates of the Live list (idempotent). */
export async function watchLives() {
  clearInterval(poll);
  poll = setInterval(() => document.visibilityState === 'visible' && lives.refresh(), 30_000);
  if (channel) return;
  try {
    const sb = await supabase();
    channel = sb.channel('mw-core-lives')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'mw_video_live_sessions' }, () => {
        clearTimeout(debounce);
        debounce = setTimeout(() => lives.refresh(), 400);
      })
      .subscribe();
  } catch { /* poll keeps it fresh */ }
}

export async function createSession({ room, title, scope = 'public' }) {
  // One LIVE per host: sessions left open by an earlier broadcast (app closed, connection lost) end first,
  // so viewers never land in an old room.
  await writeLiveSession(`mw_video_live_sessions?host_id=eq.${auth.userId}&is_live=eq.true`, {
    method: 'PATCH', body: { is_live: false, status: 'ended', ended_at: new Date().toISOString() },
  }).catch(() => {});
  const rows = await writeLiveSession('mw_video_live_sessions', {
    method: 'POST', prefer: 'return=representation',
    body: { room_name: room, host_id: auth.userId, host_name: auth.name, title, scope: scope === 'followers' ? 'followers' : 'public', is_live: true, status: 'live', started_at: new Date().toISOString(), ended_at: null },
  });
  return rows?.[0];
}

export const endSession = room => writeLiveSession(`mw_video_live_sessions?room_name=eq.${encodeURIComponent(room)}&host_id=eq.${auth.userId}`, {
  method: 'PATCH', body: { is_live: false, status: 'ended', ended_at: new Date().toISOString() },
});
