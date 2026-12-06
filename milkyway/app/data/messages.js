// Direct-message threads: history from the site API, sending straight to Supabase as the signed-in user
// (row-level security + the receiver's "who can message me" setting decide), and live delivery through
// Supabase Realtime (mw_messages is in the realtime publication).
import { config } from '../config.js';
import { api, rest, auth, supabase } from '../core/net.js';
import { resource } from '../core/sync.js';
import { bus } from '../core/events.js';
import { inbox } from './chats.js';
import { removeChatMedia, sendViewOnce, uploadChatMedia } from './chat-media.js';
import { containsPrivateContact, safePublicText } from './usernames.js';
import { profiles } from './profiles.js';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const THREAD_CACHE_LIMIT = 200;
const listeners = new Set();
const threadSources = new Map();
let channel = null;
let connecting = null;

function threadSource(peer) {
  if (!threadSources.has(peer)) {
    threadSources.set(peer, resource(`messages:thread:${peer}`, async () => {
      const data = await api(`${config.api.message}?peer=${encodeURIComponent(peer)}`, { timeout: 12000 });
      return (data?.messages || []).slice().reverse();
    }, {
      maxAge: 30_000,
      persist: rows => (Array.isArray(rows) ? rows : [])
        .filter(row => !row?.pending && !row?.failed)
        .map(row => row?.view_once
          ? { ...row, body: '', media_url: '', media_type: '', media_metadata: {} }
          : row)
        .slice(-THREAD_CACHE_LIMIT),
    }));
  }
  return threadSources.get(peer);
}

function updateCachedThread(peer, update) {
  const source = threadSources.get(peer);
  if (!Array.isArray(source?.value)) return;
  source.mutate(rows => update(rows));
}

function rememberMessage(peer, message) {
  if (!message?.id) return;
  updateCachedThread(peer, rows => {
    const next = new Map(rows.map(row => [String(row.id), row]));
    next.set(String(message.id), { ...(next.get(String(message.id)) || {}), ...message });
    return [...next.values()]
      .sort((a, b) => Date.parse(a.created_at || '') - Date.parse(b.created_at || ''))
      .slice(-THREAD_CACHE_LIMIT);
  });
}

function forgetMessage(id, peer = '') {
  const sources = peer ? [[peer, threadSources.get(peer)]] : threadSources.entries();
  for (const [, source] of sources) {
    if (Array.isArray(source?.value)) source.mutate(rows => rows.filter(row => String(row.id) !== String(id)));
  }
}

/** Newest last. */
export async function loadThread(peer) {
  if (!UUID.test(peer)) throw new Error('Invalid conversation');
  const source = threadSource(peer);
  const cached = await source.load();
  if (Array.isArray(cached)) return cached;
  const fresh = await source.refresh();
  if (Array.isArray(fresh)) return fresh;
  if (source.error) throw source.error;
  return [];
}

export async function sendMessage(peer, body) {
  const text = String(body || '').trim().slice(0, 4000);
  if (!text) throw new Error('Empty message');
  const rows = await rest('mw_messages?select=*', {
    method: 'POST', prefer: 'return=representation',
    body: { sender_id: auth.userId, receiver_id: peer, body: text },
  });
  const message = Array.isArray(rows) ? rows[0] : rows;
  rememberMessage(peer, message);
  inbox.refresh();
  return message;
}

export async function diagnoseMessageSendFailure(error, peer, senderId) {
  const errorText = [error?.message, error?.details, error?.hint].filter(Boolean).join(' ');
  if (error?.status !== 403 && error?.code !== '42501' && !/row-level security/i.test(errorText)) return null;
  try {
    const client = await supabase();
    const { data: userData, error: userError } = await client.auth.getUser();
    if (userError) throw userError;
    const authenticatedId = userData?.user?.id || '';
    if (!authenticatedId || authenticatedId !== senderId) return 'session-changed';
    const { data: allowed, error: policyError } = await client.rpc('mw_dm_contact_allowed', {
      sender: authenticatedId, receiver: peer,
    });
    if (policyError) throw policyError;
    return allowed === false ? 'privacy' : allowed === true ? 'policy-mismatch' : 'unknown';
  } catch (diagnosticError) {
    console.error('[dm] send permission diagnosis failed', {
      status: diagnosticError?.status, code: diagnosticError?.code,
    }, diagnosticError);
    return 'unknown';
  }
}

export async function sendOneViewText(peer, body) {
  const text = String(body || '').trim().slice(0, 12000);
  if (!text) throw new Error('Empty message');
  const id = crypto.randomUUID();
  const message = await sendViewOnce({ id, receiver: peer, messageType: 'text', body: text });
  rememberMessage(peer, message);
  inbox.refresh();
  return message;
}

export async function sendDirectMedia(peer, { file, noteType = '', viewOnce = false, peaks = [], duration = 0, walkie = false } = {}) {
  const id = crypto.randomUUID();
  const uploaded = await uploadChatMedia(file, { id, viewOnce });
  const messageType = noteType || uploaded.messageType;
  const labels = { image: 'Photo', video: 'Video', audio: 'Audio', voice_note: 'Voice note', video_note: 'Video note' };
  const metadata = noteType === 'voice_note'
    ? { waveform: peaks.slice(0, 120), ...(walkie ? { walkie: true, duration } : {}) }
    : {};
  try {
    let message;
    if (viewOnce) {
      message = await sendViewOnce({
        id, receiver: peer, messageType, body: '',
        bucket: uploaded.bucket, path: uploaded.path, mediaType: uploaded.mediaType, metadata,
      });
    } else {
      const rows = await rest('mw_messages?select=*', {
        method: 'POST', prefer: 'return=representation',
        body: {
          id, sender_id: auth.userId, receiver_id: peer, body: labels[messageType] || labels[uploaded.messageType],
          message_type: messageType, media_url: uploaded.url, media_type: uploaded.mediaType, media_metadata: metadata,
          duration: messageType === 'voice_note' ? Math.max(0, Math.floor(Number(duration) || 0)) : 0,
        },
      });
      message = Array.isArray(rows) ? rows[0] : rows;
    }
    rememberMessage(peer, message);
    inbox.refresh();
    return message;
  } catch (error) {
    await removeChatMedia(uploaded).catch(cleanupError => console.warn('[dm-media] failed to remove unlinked upload', cleanupError));
    throw error;
  }
}

/** Marks everything this peer sent me as read (the only column people may update on mw_messages). */
export function markRead(peer) {
  if (!auth.userId || !UUID.test(peer)) return Promise.resolve();
  const readAt = new Date().toISOString();
  return rest(`mw_messages?sender_id=eq.${peer}&receiver_id=eq.${auth.userId}&read_at=is.null`, {
    method: 'PATCH', body: { read_at: readAt },
  }).then(result => {
    updateCachedThread(peer, rows => rows.map(row => row.sender_id === peer && row.receiver_id === auth.userId && !row.read_at
      ? { ...row, read_at: readAt } : row));
    return result;
  });
}

export async function deleteForMe(id) {
  await api(`${config.api.message}?action=hide`, { method: 'POST', body: { ids: [id] } });
  forgetMessage(id);
}

export async function deleteForEveryone(id) {
  await api(`${config.api.message}?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
  forgetMessage(id);
}

/** fn({ type: 'INSERT' | 'UPDATE' | 'DELETE', message }) for messages I send or receive (any device). */
export function onMessage(fn) {
  listeners.add(fn);
  connect();
  return () => listeners.delete(fn);
}

function connect() {
  if (channel || connecting || !auth.signedIn()) return connecting;
  const me = auth.userId;
  const task = (async () => {
    const sb = await supabase();
    if (channel || auth.userId !== me) return;
    const emit = payload => {
      const message = payload.eventType === 'DELETE' ? payload.old : payload.new;
      if (message?.sender_id && message?.receiver_id) {
        const peer = String(message.sender_id) === me ? String(message.receiver_id) : String(message.sender_id);
        if (payload.eventType === 'DELETE') forgetMessage(message.id, peer);
        else rememberMessage(peer, message);
      }
      listeners.forEach(fn => { try { fn({ type: payload.eventType, message }); } catch {} });
      if (payload.eventType === 'INSERT' || payload.eventType === 'UPDATE') inbox.refresh();
    };
    const nextChannel = sb.channel(`mw-dm-${me}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'mw_messages', filter: `receiver_id=eq.${me}` }, emit)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'mw_messages', filter: `sender_id=eq.${me}` }, emit);
    channel = nextChannel;
    nextChannel.subscribe(status => {
      if (!['CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED'].includes(status) || channel !== nextChannel) return;
      channel = null;
      console.warn(`[messages] realtime ${status.toLowerCase()}.`);
      void sb.removeChannel(nextChannel).catch(error => console.warn('[messages] stale realtime channel cleanup failed.', error));
      setTimeout(() => { if (auth.userId === me && listeners.size) connect(); }, 1000);
    });
  })();
  connecting = task;
  return task.catch(error => {
    console.warn('[messages] realtime connection failed.', error);
    if (channel) {
      const failed = channel;
      channel = null;
      void supabase().then(client => client.removeChannel(failed))
        .catch(cleanupError => console.warn('[messages] failed realtime channel cleanup failed.', cleanupError));
    }
  }).finally(() => {
    if (connecting === task) connecting = null;
  });
}

bus.on('auth', async () => {
  const old = channel;
  channel = null;
  if (old) {
    try { await (await supabase()).removeChannel(old); }
    catch (error) { console.warn('[messages] old realtime channel could not be removed.', error); }
  }
  if (auth.signedIn() && listeners.size) connect();
});

window.addEventListener('online', () => {
  if (!auth.signedIn() || !listeners.size) return;
  const old = channel;
  channel = null;
  const reconnect = async () => {
    if (old) {
      try { (await supabase()).removeChannel(old); }
      catch (error) { console.warn('[messages] stale realtime channel could not be removed.', error); }
    }
    connect();
  };
  void reconnect().catch(error => console.warn('[messages] realtime reconnect failed.', error));
});

/** People search for starting a new conversation (name or @username). */
export async function searchPeople(query, { recent = false } = {}) {
  const rawQuery = String(query || '').trim().replace(/^@/, '').replace(/\s+/g, ' ');
  if ((!recent && rawQuery.length < 2) || rawQuery.length > 80 || containsPrivateContact(rawQuery)) return [];
  const q = rawQuery.replace(/[,()"\\]/g, '').trim();
  if (!recent && q.length < 2) return [];
  const sb = await supabase();
  const search = includeFullName => {
    const columns = ['id', 'display_name', ...(includeFullName ? ['full_name'] : []), 'username', 'avatar_url'];
    let request = sb.from('mw_profiles').select(columns.join(','));
    if (q.length >= 2) {
      const pattern = `*${q.replace(/[%_*\\]/g, '\\$&')}*`;
      const searchable = ['username', 'display_name', ...(includeFullName ? ['full_name'] : [])];
      request = request.or(searchable.map(column => `${column}.ilike.${pattern}`).join(','));
    }
    return request.limit(100);
  };
  let result = await search(true);
  const fullNameMissing = result.error
    && /full_name/i.test(String(result.error.message || ''))
    && (['42703', 'PGRST204', 'PGRST100'].includes(String(result.error.code || ''))
      || /schema cache|does not exist|not found|unknown column|failed to parse/i.test(String(result.error.message || '')));
  if (fullNameMissing) result = await search(false);
  const { data: rows, error } = result;
  if (error) throw error;
  profiles.prime(rows || []);
  const people = new Map();
  for (const row of rows || []) {
    if (!row || row.id == null || /^(?:null|undefined)$/i.test(String(row.id))
      || String(row.id) === auth.userId) continue;
    const person = {
      id: String(row.id),
      name: safePublicText(row.full_name || row.display_name) || safePublicText(row.username) || 'MilkyWay',
      username: safePublicText(row.username).replace(/^@/, '').toLowerCase(),
      avatar: safePublicText(row.avatar_url),
    };
    people.set(person.id, person);
  }
  for (const person of profiles.matching(q)) {
    if (person.id !== auth.userId && person.private !== true && !people.has(person.id)) people.set(person.id, {
      id: person.id, name: person.name, username: person.username, avatar: person.avatar,
    });
  }
  return [...people.values()];
}
