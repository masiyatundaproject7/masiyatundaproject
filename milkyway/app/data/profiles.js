// Profile cache: authors seen in the feed / Lives / inbox are kept on the device, so names and avatars render
// instantly (and offline) everywhere. Follow state is remembered per account.
import { store } from '../core/store.js';
import { rest, auth } from '../core/net.js';
import { scoped } from '../core/sync.js';
import { bus } from '../core/events.js';
import { safePublicText } from './usernames.js';

const memory = new Map();
const following = new Set();
const requested = new Set();
const profileRefreshAt = new Map();
const PROFILE_MAX_AGE = 5 * 60 * 1000;
const FOLLOWING_MAX_AGE = 60 * 1000;
let followLoaded = false;
let followingRefresh = null;
let followingRefreshAt = 0;

const normalize = row => {
  if (!row || row.id == null) return null;
  const id = String(row.id).trim();
  if (!id || /^(?:null|undefined)$/i.test(id)) return null;
  const username = safePublicText(row.username).replace(/^@/, '').toLowerCase();
  return {
    id,
    name: safePublicText(row.name) || safePublicText(row.full_name) || safePublicText(row.display_name) || username || 'MilkyWay',
    username,
    avatar: safePublicText(row.avatar) || safePublicText(row.avatar_url),
    cover: safePublicText(row.cover) || safePublicText(row.cover_url),
    private: row.private == null && row.is_private == null ? null : Boolean(row.private ?? row.is_private),
  };
};

export const profiles = {
  /** Seed from data that already arrived with a feed page / Live list (no extra request). */
  prime(list) {
    for (const item of list || []) {
      const incoming = normalize(item);
      if (!incoming) continue;
      const before = memory.get(incoming.id);
      const hasName = safePublicText(item.name) || safePublicText(item.full_name) || safePublicText(item.display_name);
      const hasUsername = safePublicText(item.username);
      const hasAvatar = safePublicText(item.avatar) || safePublicText(item.avatar_url);
      const hasCover = safePublicText(item.cover) || safePublicText(item.cover_url);
      const profile = {
        ...incoming,
        name: hasName || before?.name || incoming.name,
        username: hasUsername ? incoming.username : before?.username || incoming.username,
        avatar: hasAvatar || before?.avatar || incoming.avatar,
        cover: hasCover || before?.cover || incoming.cover,
        private: incoming.private == null ? before?.private ?? null : incoming.private,
      };
      memory.set(profile.id, profile);
      profileRefreshAt.delete(profile.id);
      if (!before || before.avatar !== profile.avatar || before.name !== profile.name
        || before.username !== profile.username || before.cover !== profile.cover || before.private !== profile.private
        || store.age(`profile:${profile.id}`) > PROFILE_MAX_AGE) store.set(`profile:${profile.id}`, profile);
    }
  },
  update(item) {
    const profile = normalize(item);
    if (!profile?.id) return;
    memory.set(profile.id, profile);
    store.set(`profile:${profile.id}`, profile);
    bus.emit('profile', profile);
  },
  peek: id => memory.get(String(id)) || null,
  async cached(id) {
    const key = String(id);
    if (memory.has(key)) return memory.get(key);
    const profile = normalize(await store.get(`profile:${key}`));
    if (profile?.id !== key) return null;
    memory.set(key, profile);
    return profile;
  },
  matching(query) {
    const needle = safePublicText(query).replace(/^@/, '').toLocaleLowerCase();
    if (needle.length < 2) return [];
    return [...memory.values()].filter(profile =>
      `${profile.name} ${profile.username}`.toLocaleLowerCase().includes(needle));
  },
  /** Many at once: memory → device → one network request for the rest. */
  async many(ids) {
    const wanted = [...new Set(ids.map(String))];
    const missing = [];
    const stale = [];
    for (const id of wanted) {
      const key = `profile:${id}`;
      if (memory.has(id)) {
        if (store.age(key) > PROFILE_MAX_AGE
          && Date.now() - (profileRefreshAt.get(id) || 0) > PROFILE_MAX_AGE) stale.push(id);
        continue;
      }
      const saved = await store.get(key);
      if (saved) {
        const profile = normalize(saved);
        if (profile?.id === id) {
          memory.set(id, profile);
          if (store.age(key) > PROFILE_MAX_AGE
            && Date.now() - (profileRefreshAt.get(id) || 0) > PROFILE_MAX_AGE) stale.push(id);
        } else missing.push(id);
      } else missing.push(id);
    }
    const refreshIds = [...new Set([...missing, ...stale])].slice(0, 100);
    if (refreshIds.length) {
      refreshIds.forEach(id => profileRefreshAt.set(id, Date.now()));
      const refresh = () => rest(`mw_profiles?id=in.(${refreshIds.join(',')})&select=id,display_name,username,avatar_url`)
        .then(rows => profiles.prime(rows || []))
        .catch(error => {
          if (navigator.onLine !== false) console.warn('[profiles] cached profile refresh failed', error);
        });
      if (missing.length) await refresh();
      else void refresh();
    }
    return new Map(wanted.map(id => [id, memory.get(id) || null]));
  },
  isFollowing: id => following.has(String(id)),
  isRequested: id => requested.has(String(id)),
  setRequested(id, on) {
    on ? requested.add(String(id)) : requested.delete(String(id));
    bus.emit('follow', { id: String(id), on: following.has(String(id)), requested: on });
  },
  setFollowing(id, on) {
    on ? following.add(String(id)) : following.delete(String(id));
    store.set(scoped('following'), [...following]);
    bus.emit('follow', { id: String(id), on });
  },
  /** Who the signed-in user follows (cached; refreshed quietly). */
  async loadFollowing() {
    if (!auth.signedIn()) { following.clear(); return following; }
    if (!followLoaded) {
      followLoaded = true;
      const key = scoped('following');
      (await store.get(key) || []).forEach(id => following.add(id));
    }
    if (store.age(scoped('following')) > FOLLOWING_MAX_AGE
      && Date.now() - followingRefreshAt > FOLLOWING_MAX_AGE) void profiles.refreshFollowing();
    return following;
  },
  async refreshFollowing() {
    if (!auth.signedIn()) { following.clear(); return false; }
    if (followingRefresh) return followingRefresh;
    followingRefreshAt = Date.now();
    const userId = auth.userId;
    followingRefresh = rest(`mw_follows?follower_id=eq.${userId}&select=following_id&limit=2000`)
      .then(rows => {
        if (auth.userId !== userId) return false;
        following.clear();
        (rows || []).forEach(row => following.add(String(row.following_id)));
        store.set(scoped('following'), [...following]);
        bus.emit('follow', null);
        return true;
      })
      .catch(error => {
        if (navigator.onLine !== false) console.warn('[profiles] following list refresh failed', error);
        return false;
      })
      .finally(() => { followingRefresh = null; });
    return followingRefresh;
  },
};
bus.on('auth', () => {
  following.clear();
  requested.clear();
  followLoaded = false;
  followingRefresh = null;
  followingRefreshAt = 0;
  profiles.loadFollowing();
});
