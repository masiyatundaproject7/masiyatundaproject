// Feed repository: cached pages per scope, background refresh, infinite paging,
// and optimistic like / save / follow that survive going offline.
import { config } from '../config.js';
import { api, rest, auth, supabase } from '../core/net.js';
import { resource, perform, registerOp } from '../core/sync.js';
import { bus } from '../core/events.js';
import { profiles } from './profiles.js';
import { loadPublicPosts } from './public-posts.js';
import { t } from '../core/i18n.js';
import { toast } from '../ui/dom.js';

const pageUrl = (scope, before) => {
  const params = new URLSearchParams({ action: 'page', scope, limit: String(config.feed.pageSize) });
  if (before) params.set('before', before);
  return `${config.api.feed}?${params}`;
};

async function fetchPage(scope, before) {
  if (scope !== 'foryou' && !auth.userId) return { posts: [], next: null };
  const page = await api(pageUrl(scope, before), { timeout: 9000 });
  if (!page || typeof page !== 'object' || !Array.isArray(page.posts)) {
    throw new Error('The feed service returned an invalid posts page.');
  }
  let posts = page.posts.filter(post => post && typeof post === 'object' && post.id != null);
  if (scope === 'foryou' && !before) {
    const sb = await supabase();
    const publicPosts = await loadPublicPosts(sb, { publishedOnly: true });
    posts = [...posts, ...publicPosts].sort((a, b) => Date.parse(b.createdAt || b.created_at || '') - Date.parse(a.createdAt || a.created_at || ''));
  }
  profiles.prime(posts.map(post => post.author));
  return { posts, next: typeof page.next === 'string' && page.next ? page.next : null };
}

export async function fetchSharedPost(id) {
  const params = new URLSearchParams({ action: 'share', id });
  const result = await api(`${config.api.feed}?${params}`, { timeout: 10000 });
  if (!result?.post) throw new Error(t('imageUnavailable'));
  profiles.prime([result.post.author]);
  return result.post;
}

const feeds = new Map();
const feedKey = scope => `${auth.userId || 'guest'}:${scope}`;
let postsChannel = null;
let postsStart = null;
let postsRefresh = 0;
export function feed(scope = 'foryou') {
  const key = feedKey(scope);
  if (feeds.has(key)) return feeds.get(key);
  // The device keeps only the newest posts; the cursor is moved so paging resumes right after them.
  const persist = value => {
    const limit = config.feed.cacheLimit;
    if (!value?.posts || value.posts.length <= limit) return value;
    return { posts: value.posts.slice(0, limit), next: value.posts[limit - 1].createdAt };
  };
  // For You retains its loaded pages on refresh; scoped feeds replace data so unfollowed authors are removed.
  const refreshFirstPage = () => fetchPage(scope).then(page => {
    const old = source.value;
    if (scope !== 'foryou' || !old?.posts?.length) return page;
    const fresh = new Map(page.posts.map(post => [post.id, post]));
    const rest = old.posts.filter(post => !fresh.has(post.id));
    return { posts: [...page.posts, ...rest], next: rest.length ? old.next : page.next };
  });
  const source = resource(`feed:${key}`, refreshFirstPage, {
    maxAge: 45_000,
    persist,
    onError: error => console.warn('[feed] refresh failed', error),
  });
  const throwIfUnavailable = value => {
    if (source.error && !Array.isArray(value?.posts)) throw source.error;
    return value;
  };
  let loadingMore = null;
  const api = {
    source,
    load: () => source.load().then(throwIfUnavailable),
    refresh: () => source.refresh().then(throwIfUnavailable),
    /** Appends the next page; the device copy keeps only the newest posts. */
    more() {
      const current = source.value;
      if (loadingMore || !current?.next) return loadingMore || Promise.resolve(false);
      loadingMore = fetchPage(scope, current.next).then(page => {
        const seen = new Set(current.posts.map(post => post.id));
        const posts = [...current.posts, ...page.posts.filter(post => !seen.has(post.id))];
        source.mutate({ posts, next: page.next });
        return page.posts.length > 0;
      }).finally(() => { loadingMore = null; });
      return loadingMore;
    },
  };
  feeds.set(key, api);
  return api;
}

/** Keeps the visible feed fresh when a post is inserted, changed or removed by any account. */
export function watchPosts(getScope = () => 'foryou') {
  if (postsChannel) return Promise.resolve();
  if (postsStart) return postsStart;
  const start = async () => {
    const refresh = () => {
      clearTimeout(postsRefresh);
      postsRefresh = setTimeout(() => {
        const active = feed(getScope())?.source;
        active?.refresh().catch(error => console.warn('[feed] realtime refresh failed', error));
      }, 350);
    };
    try {
      const sb = await supabase();
      postsChannel = sb.channel('mw-orbit-posts')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'mw_posts' }, refresh)
        .subscribe(status => {
          if (['CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED'].includes(status)) {
            console.warn(`[feed] posts realtime ${status.toLowerCase()}; Orbit refresh remains manual`);
          }
        });
    } catch (error) {
      console.warn('[feed] could not start posts realtime', error);
    }
  };
  postsStart = start().finally(() => { postsStart = null; });
  return postsStart;
}

/** Posts deleted on this device; views drop them even from pages they still hold in memory. */
export const deletedPosts = new Set();
const dropPost = postId => feeds.forEach(({ source }) => {
  const value = source.value;
  if (value?.posts?.some(post => String(post.id) === String(postId))) {
    source.mutate({ ...value, posts: value.posts.filter(post => String(post.id) !== String(postId)) });
  }
});
const pruneStalePost = postId => {
  dropPost(postId);
  bus.emit('post-cache-pruned', { id: String(postId) });
  feeds.forEach(({ source }) => source.refresh().catch(error => {
    console.warn('[feed] refresh failed after pruning an unavailable post.', error);
  }));
};
const STORAGE_PREFIX = '/storage/v1/object/public/portfolio/';
const storagePath = url => {
  const at = String(url || '').indexOf(STORAGE_PREFIX);
  return at === -1 ? '' : decodeURIComponent(String(url).slice(at + STORAGE_PREFIX.length).split('?')[0]);
};
const postDeleteContext = (post, userId) => ({
  postId: post?.id == null ? null : String(post.id),
  postIdType: typeof post?.id,
  postAuthorId: post?.author_id ?? null,
  postUserId: post?.user_id ?? null,
  postOwnerId: post?.owner_id ?? null,
  nestedAuthorId: post?.author?.id ?? null,
  sessionUserId: userId || null,
});

const updatePost = (postId, change) => feeds.forEach(({ source }) => {
  const value = source.value;
  if (!value?.posts?.some(post => post.id === postId)) return;
  source.mutate({ ...value, posts: value.posts.map(post => (post.id === postId ? { ...post, ...change(post) } : post)) });
});

// ---- Writes (idempotent, so a replay after a flaky connection never double-counts) ----
// Row-level security only lets people write their own rows. An operation queued offline by another account on this
// device (or before sign-out) would be refused with "violates row-level security policy", so it is dropped instead.
const ownOp = send => op => (op.user && op.user === auth.userId ? send(op) : Promise.resolve('skipped'));
// Keep authentication failures recognizable, but preserve database reasons for like/save write failures.
const friendly = (error, key) => {
  if (error?.status === 401) return Object.assign(new Error(t('signInToContinue')), { status: 401 });
  if (error?.status === 403 || /row-level security/i.test(String(error?.message || ''))) return Object.assign(new Error(t(key)), { status: 403 });
  return error;
};
const writeError = error => error?.status === 401 ? friendly(error, 'likeFailed') : error;
registerOp('like', ownOp(op => op.on
  ? rest('mw_signals?on_conflict=post_id,user_id,kind', { method: 'POST', prefer: 'resolution=ignore-duplicates,return=minimal', body: { post_id: op.post, user_id: op.user, kind: 'light' } })
  : rest(`mw_signals?post_id=eq.${op.post}&user_id=eq.${op.user}&kind=eq.light`, { method: 'DELETE' })));
// Saves go through the authenticated site API, which owns persistence and returns database errors to the UI.
registerOp('save', ownOp(op => api(`${config.api.feed}?action=save`, { method: 'POST', body: { post: op.post, on: op.on }, timeout: 12000 })));
registerOp('follow', ownOp(op => op.on
  ? rest('mw_follows?on_conflict=follower_id,following_id', { method: 'POST', prefer: 'resolution=ignore-duplicates,return=minimal', body: { follower_id: op.user, following_id: op.target } })
  : rest(`mw_follows?follower_id=eq.${op.user}&following_id=eq.${op.target}`, { method: 'DELETE' })));

export const actions = {
  like(post, on) {
    if (!auth.userId) return Promise.reject(friendly({ status: 401 }, 'likeFailed'));
    const previous = { liked: !!post.liked, likes: Math.max(0, Number(post.likes) || 0) };
    updatePost(post.id, current => ({ liked: on, likes: Math.max(0, current.likes + (on === current.liked ? 0 : on ? 1 : -1)) }));
    return perform('like', { post: post.id, user: auth.userId, on }).catch(error => {
      updatePost(post.id, current => current.liked === on ? previous : {});
      throw writeError(error);
    });
  },
  save(post, on) {
    if (!auth.userId) return Promise.reject(friendly({ status: 401 }, 'saveFailed'));
    const wasSaved = !!post.saved;
    updatePost(post.id, () => ({ saved: on }));
    return perform('save', { post: post.id, user: auth.userId, on }).then(result => {
      if (result === 'sent' && on) toast(t('saved'));
      return result;
    }).catch(error => {
      updatePost(post.id, current => current.saved === on ? { saved: wasSaved } : {});
      throw writeError(error);
    });
  },
  async setAudience(post, audience) {
    if (!auth.userId || String(post?.author_id || '') !== String(auth.userId)) {
      throw Object.assign(new Error(t('signInToContinue')), { status: 401 });
    }
    if (!post?.id || !['everyone', 'only_me'].includes(audience)) throw new Error(t('retry'));
    const result = await api(`/api/milkyway-gallery?action=audience&id=${encodeURIComponent(post.id)}`, {
      method: 'POST', body: { audience }, timeout: 12000,
    });
    post.audience = result?.audience || audience;
    if (post.audience !== 'everyone') dropPost(post.id);
    else feeds.forEach(({ source }) => source.refresh().catch(error => console.warn('[feed] public post refresh failed', error)));
    return post.audience;
  },
  async follow(authorId, on) {
    if (on) {
      const cached = profiles.peek(authorId);
      const isPrivate = cached?.private;
      if (isPrivate) {
        profiles.setRequested(authorId, true);
        try {
          await rest('mw_follow_requests?on_conflict=requester_id,target_id', {
            method: 'POST', prefer: 'resolution=ignore-duplicates,return=minimal',
            body: { requester_id: auth.userId, target_id: authorId },
          });
          return 'requested';
        } catch (error) {
          profiles.setRequested(authorId, false);
          throw friendly(error, 'followFailed');
        }
      }
    } else if (profiles.isRequested(authorId)) {
      profiles.setRequested(authorId, false);
      try {
        await rest(`mw_follow_requests?requester_id=eq.${auth.userId}&target_id=eq.${authorId}`, { method: 'DELETE' });
        return 'cancelled';
      } catch (error) {
        profiles.setRequested(authorId, true);
        throw friendly(error, 'followFailed');
      }
    }
    profiles.setFollowing(authorId, on);
    return perform('follow', { target: authorId, user: auth.userId, on }).catch(error => { profiles.setFollowing(authorId, !on); throw friendly(error, 'followFailed'); });
  },
  /** Deletes one of the signed-in user's posts after cleaning its attached documents. */
  async remove(post) {
    const userId = auth.userId;
    const postId = post?.id == null ? '' : String(post.id).trim();
    const context = postDeleteContext(post, userId);
    if (!auth.signedIn() || !userId || !postId || /^(?:null|undefined)$/i.test(postId)) {
      throw Object.assign(new Error('Sign in first.'), { status: 401 });
    }

    const sb = await supabase();
    const preflight = await sb.from('mw_posts').select('id,author_id').eq('id', postId).maybeSingle();
    if (preflight.error) {
      console.error('[feed] post deletion ownership preflight failed.', {
        ...context,
        code: preflight.error.code,
        message: preflight.error.message,
        details: preflight.error.details,
        hint: preflight.error.hint,
      });
      throw preflight.error;
    }
    if (!preflight.data) {
      const error = Object.assign(new Error(
        `Post ${postId} no longer exists or is not visible to this account. It was removed from the local list, which is being refreshed.`,
      ), { code: 'MW_POST_DELETE_PREFLIGHT_NO_ROW', status: 403, stale: true });
      console.error('[feed] post deletion found no visible row during ownership preflight.', context);
      pruneStalePost(postId);
      throw error;
    }

    const databaseAuthorId = String(preflight.data.author_id || '');
    if (databaseAuthorId !== String(userId)) {
      const error = Object.assign(new Error(
        `Post ${postId} is no longer owned by this account. It was removed from the local list, which is being refreshed.`,
      ), { code: 'MW_POST_DELETE_OWNER_MISMATCH', status: 403, stale: true });
      console.error('[feed] post deletion ownership mismatch.', {
        ...context,
        databasePostId: preflight.data.id,
        databaseAuthorId,
      });
      pruneStalePost(postId);
      throw error;
    }

    const objectAuthorIds = [post?.author_id, post?.user_id, post?.owner_id, post?.author?.id]
      .filter(value => value != null && String(value).trim())
      .map(String);
    if (objectAuthorIds.some(authorId => authorId !== databaseAuthorId)) {
      console.warn('[feed] stale post owner fields differ from the database row; using the verified database owner.', {
        ...context,
        databasePostId: preflight.data.id,
        databaseAuthorId,
      });
    }

    try {
      await api(`/api/milkyway-gallery?action=post&id=${encodeURIComponent(postId)}`, { method: 'DELETE', timeout: 15000 });
    } catch (error) {
      console.error('[feed] attached document cleanup failed; post was not deleted.', { ...context, error });
      throw error;
    }
    const { data, error } = await sb.from('mw_posts').delete()
      .eq('id', postId).eq('author_id', userId).select('id');
    if (error) {
      console.error('[feed] post deletion failed.', {
        ...context,
        databasePostId: preflight.data.id,
        databaseAuthorId,
        code: error.code,
        message: error.message,
        details: error.details,
        hint: error.hint,
      });
      throw error;
    }
    if (!data?.length) {
      const current = await sb.from('mw_posts').select('id,author_id').eq('id', postId).maybeSingle();
      if (!current.error && (!current.data || String(current.data.author_id || '') !== String(userId))) {
        const reason = current.data ? 'the owner no longer matches' : 'the row no longer exists or is visible';
        const staleError = Object.assign(new Error(
          `Post ${postId} is stale (${reason}). It was removed from the local list, which is being refreshed.`,
        ), { code: 'MW_POST_DELETE_STALE_ROW', status: 403, stale: true });
        console.warn('[feed] post became unavailable between ownership preflight and delete.', {
          ...context,
          databasePostId: current.data?.id || preflight.data.id,
          databaseAuthorId: current.data?.author_id ?? null,
          lookupError: current.error || null,
        });
        pruneStalePost(postId);
        throw staleError;
      }
      if (current.error) {
        console.warn('[feed] post could not be rechecked after a zero-row delete.', {
          ...context,
          code: current.error.code,
          message: current.error.message,
          details: current.error.details,
          hint: current.error.hint,
        });
      }
      const deleteError = Object.assign(new Error(
        `Delete matched 0 rows for post ${postId}: database author_id=${databaseAuthorId}, signed-in user id=${userId}. The row may have changed, or the mw_posts DELETE policy excluded it.`,
      ), {
        code: 'MW_POST_DELETE_NO_ROW',
        status: 403,
      });
      console.error('[feed] delete matched no row after a successful ownership preflight.', {
        ...context,
        databasePostId: preflight.data.id,
        databaseAuthorId,
      });
      throw deleteError;
    }
    deletedPosts.add(postId);
    dropPost(postId);
    bus.emit('post-deleted', { id: postId });
    const path = storagePath(post.media_url || post.media?.url);
    if (path.startsWith(`milkyway/${userId}/`)) sb.storage.from('portfolio').remove([path, `${path}.poster.jpg`]).catch(() => {});
    return true;
  },
  commentAdded(postId) { updatePost(postId, current => ({ comments: current.comments + 1 })); },
};
