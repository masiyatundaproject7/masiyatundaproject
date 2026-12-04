// Feed view: full-screen vertical short-video feed on top of VerticalPager + playback manager.
//  - 3–5 slides in the DOM, recycled; video sources only on the active slide and its neighbours.
//  - Renders the device copy instantly, then merges background refreshes without moving the user.
//  - Double-tap to like (with burst), tap to pause / unmute (videos) or open full size (photos),
//    rail: profile+follow, like, comments, save, gift, share.
import { config } from '../config.js';
import { auth, isOnline, supabase } from '../core/net.js';
import { bus, idle } from '../core/events.js';
import { device } from '../core/device.js';
import { setImage, poster, mediaKind, TRANSPARENT_VIDEO_POSTER } from '../core/media.js';
import { downloadPostMedia } from '../core/post-download.js';
import { t } from '../core/i18n.js';
import { feed, actions, deletedPosts, watchPosts } from '../data/feed.js';
import { profiles } from '../data/profiles.js';
import { VerticalPager } from './pager.js';
import { playback } from './playback.js';
import { h, icon, count, toast, paintAvatar, brandMark, avatar, mediaPlaceholder } from './dom.js';
import { loadAds, loadSuggestions, weave, adImpression, adClick, dismissAd } from '../data/promoted.js';
import { openShare } from './share-sheet.js';

const DOUBLE_TAP_MS = 260;
const downloadIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 3h2v10.2l3.6-3.6 1.4 1.4-6 6-6-6 1.4-1.4 3.6 3.6V3zM4 19h16v2H4z"/></svg>';
const downloadedIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9.2 17.2-5-5 1.4-1.4 3.6 3.6 9.2-9.2 1.4 1.4z"/></svg>';
const postMediaUrl = post => String(post?.media?.url || post?.media_url || '');
const postPreviewUrl = post => String(post?.media?.previewItems?.[0] || post?.media_preview_items?.[0] || postMediaUrl(post));
const postActionMediaKind = (slide, post) => {
  const media = post?.media || {};
  const hints = [media.mediaType, media.type, media.kind, post?.mediaType, post?.media_type, post?.type, post?.kind]
    .map(value => String(value || '').toLowerCase());
  if (hints.some(value => /^video(?:\/|$)/.test(value))) return 'video';
  if (hints.some(value => /^(?:image|photo)(?:\/|$)/.test(value))) return 'image';
  if (slide?._refs?.video && !slide._refs.video.hidden) return 'video';
  if (slide?._refs?.img && !slide._refs.img.hidden) return 'image';
  const mime = String(media.mimeType || media.mime_type || post?.mimeType || post?.mime_type || '').toLowerCase();
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('image/')) return 'image';
  const url = postMediaUrl(post);
  if (/\.(mp4|m4v|mov|webm|ogv|3gp)(?:[?#]|$)/i.test(url)) return 'video';
  return mediaKind(post);
};
const hasFeedPosts = value => Array.isArray(value?.posts)
  && value.posts.some(post => post && typeof post === 'object' && !post.kind && post.id && !deletedPosts.has(post.id));
const displayText = value => {
  if (typeof value !== 'string') return '';
  const cleaned = value.trim();
  if (/^(?:null|undefined)$/i.test(cleaned)) return '';
  return cleaned.replace(/\b(?:null|undefined)\b/gi, '').replace(/\s{2,}/g, ' ').trim();
};

export class FeedView {
  constructor(root, { requireLogin, openComments, openGifts, openProfile, openFollowers, openPost, beginProfileTransition, beginFollowersTransition }) {
    this.root = root;
    this.hooks = {
      requireLogin, openComments, openGifts, openProfile, openFollowers, openPost,
      beginProfileTransition, beginFollowersTransition,
    };
    this.scope = null;
    this.unsubscribe = null;
    this.interacted = false;
    this.statusKind = null;
    this.statusSuppressed = false;
    this.downloadStates = new Map();
    this.status = h('div', { class: 'feed-status', hidden: true });
    this.surface = h('div', { class: 'feed-pager', tabindex: '0', 'aria-roledescription': 'carousel', 'aria-label': 'Feed' });
    root.append(this.surface, this.status);
    document.addEventListener('mw:sheetchange', () => {
      this.statusSuppressed = [...document.querySelectorAll('.sheet-layer')].some(layer => !layer.hidden);
      this.status.hidden = this.statusSuppressed || !this.statusKind;
    });

    this.pager = new VerticalPager(this.surface, {
      radius: device.windowRadius,
      keyOf: post => post.id,
      create: () => this.#createSlide(),
      bind: (slide, post) => this.#bind(slide, post),
      update: (slide, post) => this.#paintCounts(slide, post),
      release: slide => this.#release(slide),
      afterRender: mounted => this.#sources(mounted),
      onChange: index => {
        if (index > 0) this.interacted = true;
        const item = this.pager.items[index];
        this.#trackView(item);
        if (item?.kind === 'ad') adImpression(item.ad);
      },
      onNearEnd: () => this.source?.more().catch(error => {
        console.warn('[feed] next page could not be loaded', error);
        toast(displayText(error?.message) || t('retry'));
      }),
      onHorizontalSwipe: (direction, post) => {
        if (post?.kind || !post?.author?.id) return;
        const state = this.panelSwipe;
        if (direction === 'left' && state?.direction !== direction) {
          Promise.resolve().then(() => this.hooks.openFollowers?.(post.author))
            .catch(error => console.error('[feed] connections panel could not be opened.', error));
        }
      },
      onHorizontalDrag: (phase, direction, progress, post, event, committed) => {
        if (phase === 'start') {
          if (post?.kind || !post?.author?.id) return;
          const side = direction === 'right' ? 'profile' : 'connections';
          const state = { side, direction, progress: 0, view: null, ended: false, commit: false, cancelled: false, failed: false };
          this.panelSwipe = state;
          const setFeedProgress = (value, animate = false) => {
            if (this.panelSwipe !== state) return;
            clearTimeout(state.resetTimer);
            this.root.style.willChange = 'transform';
            this.root.style.transition = animate ? 'transform 300ms cubic-bezier(.2,.85,.25,1)' : 'none';
            const sign = side === 'profile' ? 1 : -1;
            this.root.style.transform = `translate3d(${sign * window.innerWidth * value}px,0,0)`;
          };
          const setFeedBackProgress = (value, animate = false) => {
            if (this.panelSwipe !== state) return;
            clearTimeout(state.resetTimer);
            this.root.style.willChange = 'transform';
            this.root.style.transition = animate ? 'transform 300ms cubic-bezier(.2,.85,.25,1)' : 'none';
            const sign = side === 'profile' ? 1 : -1;
            this.root.style.transform = `translate3d(${sign * window.innerWidth * (1 - value)}px,0,0)`;
          };
          const transition = {
            setProgress: setFeedProgress,
            setBackProgress: setFeedBackProgress,
            finish: () => {
              setFeedProgress(0, true);
              state.resetTimer = setTimeout(() => {
                if (this.panelSwipe !== state) return;
                this.root.style.removeProperty('transform');
                this.root.style.removeProperty('transition');
                this.root.style.removeProperty('will-change');
              }, 330);
            },
            dispose: () => {
              if (this.panelSwipe !== state) return;
              setFeedProgress(0, true);
              state.resetTimer = setTimeout(() => {
                if (this.panelSwipe !== state) return;
                this.root.style.removeProperty('transform');
                this.root.style.removeProperty('transition');
                this.root.style.removeProperty('will-change');
                this.panelSwipe = null;
              }, 330);
            },
          };
          state.transition = transition;
          const begin = side === 'profile'
            ? this.hooks.beginProfileTransition
            : this.hooks.beginFollowersTransition;
          const openFallback = () => Promise.resolve().then(() => side === 'profile'
            ? this.hooks.openProfile?.(post.author, { fullscreen: true })
            : this.hooks.openFollowers?.(post.author))
            .catch(error => console.error(`[feed] ${side} fallback could not be opened.`, error));
          state.openFallback = openFallback;
          Promise.resolve().then(() => begin?.(post.author, transition))
            .then(view => {
              if (!view) throw new Error(`Interactive ${side} transition could not be opened.`);
              if (this.panelSwipe !== state || state.cancelled) {
                view.finishInteractive(false);
                return;
              }
              state.view = view;
              view.setInteractiveProgress(state.progress);
              if (state.ended) {
                if (state.commit) view.finishInteractive(true);
                else view.finishInteractive(false);
              }
            })
            .catch(error => {
              state.failed = true;
              console.warn(`[feed] interactive ${side} transition could not be opened.`, error);
              if (state.ended && state.commit) openFallback();
              transition.finish();
            });
          return;
        }
        const state = this.panelSwipe;
        if (!state || direction !== state.direction) return;
        if (phase === 'move') {
          state.progress = progress;
          state.transition.setProgress(progress);
          state.view?.setInteractiveProgress(progress);
          return;
        }
        if (phase === 'end') {
          state.ended = true;
          state.commit = Boolean(committed);
          state.progress = committed ? 1 : 0;
          if (state.view) state.view.finishInteractive(state.commit);
          else if (!state.commit) state.cancelled = true;
          else if (state.failed) state.openFallback?.();
        }
      },
    });
    this.#bindEvents();
    playback.onMute(muted => {
      this.root.classList.toggle('is-muted', muted);
      this.pager.mounted.forEach(slide => this.#paintMute(slide, muted));
    });
    this.root.classList.toggle('is-muted', playback.muted);
    bus.on('follow', () => this.pager.mounted.forEach(slide => { this.#paintFollow(slide, slide._post); if (slide._post?.kind === 'suggest') this.#paintSuggest(slide); }));
    this.promo = { ads: [], people: [] };
    this.#loadPromoted();
    bus.on('auth', () => this.#loadPromoted());
  }

  /** Switches feed scope. Cached posts paint immediately. */
  show(scope) {
    if (!['foryou', 'following', 'friends', 'community'].includes(scope)) return;
    this.root.dataset.scope = scope;
    document.querySelectorAll('.scope-tabs [role="tab"]').forEach(button => {
      button.setAttribute('aria-selected', String(button.dataset.scope === scope
        || (scope === 'community' && button.hasAttribute('data-community'))));
    });
    idle(() => watchPosts(() => this.scope).catch(error => console.warn('[feed] realtime setup failed', error)), 1800);
    if (scope === this.scope) { this.reload(); return; }
    this.scope = scope;
    this.unsubscribe?.();
    this.interacted = false;
    this.source = feed(scope);
    this.lastValue = null;
    this.pager.setItems([], { keepKey: false });
    this.#setStatus('loading');
    const source = this.source;
    this.unsubscribe = source.source.subscribe(value => this.#apply(value, source));
    source.load()
      .then(() => source === this.source ? source.refresh() : null)
      .then(() => this.#emptyCheck(source))
      .catch(error => {
        if (source !== this.source) return;
        if (error !== source.source.error) console.error('[feed] scope could not be loaded', error);
        this.#setStatus('feedLoadFailed', error);
      });
  }

  reload() {
    this.interacted = false;
    const source = this.source;
    if (!source) return Promise.resolve();
    this.#setStatus(this.pager.items.length || hasFeedPosts(source.source.value) ? null : 'loading');
    return source.refresh()
      .then(() => this.#emptyCheck(source))
      .catch(error => {
        if (source !== this.source) return;
        if (error !== source.source.error) console.error('[feed] refresh could not be completed', error);
        if (this.pager.items.length || hasFeedPosts(source.source.value)) this.#setStatus(null);
        else this.#setStatus('feedLoadFailed', error);
      });
  }
  focus() { this.surface.focus({ preventScroll: true }); }

  paintDownload(slide, post) {
    const button = slide?._refs?.download;
    if (!button || !post) return;
    const state = this.downloadStates.get(post.id);
    const label = button.querySelector('b');
    const iconNode = button.querySelector('.rail-icon');
    const downloading = state?.status === 'downloading';
    const saved = state?.status === 'saved' || state?.status === 'started' || state?.status === 'opened';
    button.disabled = Boolean(downloading);
    button.classList.toggle('downloading', Boolean(downloading));
    button.classList.toggle('downloaded', Boolean(saved));
    if (downloading) {
      const description = state.phase === 'watermark' ? t('applyingWatermark') : t('downloading');
      const progress = Number.isFinite(state.percent) ? ` ${state.percent}%` : '';
      label.textContent = progress.trim() || description;
      button.setAttribute('aria-label', `${description}${progress}`);
      button.title = `${description}${progress}`;
    } else if (saved) {
      label.textContent = state.status === 'opened' ? t('downloadOpen')
        : state.status === 'started' ? t('downloadStartedShort') : t('saved');
      const description = state.status === 'opened' ? t('downloadOpened')
        : state.status === 'started' ? t('downloadStarted')
          : state.native ? t('downloadAndroidSaved')
            : state.watermarked ? t('downloadWatermarked') : t('downloadOriginalFallback');
      button.setAttribute('aria-label', description);
      button.title = button.getAttribute('aria-label');
      iconNode.innerHTML = state.status === 'opened' ? downloadIcon : downloadedIcon;
    } else {
      const imagePost = postActionMediaKind(slide, post) === 'image';
      const actionLabel = imagePost ? t('save') : t('downloadShort');
      label.textContent = actionLabel;
      button.setAttribute('aria-label', imagePost ? t('save') : t('downloadPost'));
      button.title = actionLabel;
      iconNode.innerHTML = downloadIcon;
    }
  }

  async downloadPost(slide, post) {
    if (!post?.id || !postMediaUrl(post) || !['image', 'video'].includes(mediaKind(post))) return;
    const current = this.downloadStates.get(post.id);
    if (current?.status === 'downloading') return;
    const state = { status: 'downloading', phase: 'download', percent: null, watermarked: false };
    this.downloadStates.set(post.id, state);
    const paint = () => this.pager.mounted.forEach(item => {
      if (item._post?.id === post.id) this.paintDownload(item, post);
    });
    paint();
    try {
      const result = await downloadPostMedia({
        url: postMediaUrl(post),
        postId: post.id,
        kind: mediaKind(post),
        onProgress: progress => {
          if (this.downloadStates.get(post.id) !== state) return;
          state.phase = progress.phase;
          state.percent = progress.percent;
          paint();
        },
      });
      state.status = result.opened ? 'opened' : result.native ? 'saved' : 'started';
      state.native = Boolean(result.native);
      state.watermarked = result.watermarked;
      state.percent = result.direct ? null : 100;
      paint();
      const message = result.opened ? 'downloadOpened'
        : result.native ? 'downloadAndroidSaved'
          : result.direct ? 'downloadStarted'
            : result.watermarked ? 'downloadWatermarked' : 'downloadOriginalFallback';
      toast(t(message));
      setTimeout(() => {
        if (this.downloadStates.get(post.id) !== state) return;
        this.downloadStates.delete(post.id);
        paint();
      }, 2600);
    } catch (error) {
      console.error('[feed] post media download failed', error);
      this.downloadStates.delete(post.id);
      paint();
      toast(t(error?.code === 'DOWNLOAD_PERMISSION_DENIED' ? 'downloadPermissionDenied' : 'downloadFailed'));
    }
  }

  // Sponsored ads and friend suggestions load in the background and are woven in once they arrive.
  #loadPromoted() {
    Promise.all([loadAds(), loadSuggestions()]).then(([ads, people]) => {
      this.promo = { ads, people };
      if (this.lastValue?.source === this.source) this.#apply(this.lastValue.value, this.lastValue.source);
    });
  }

  #apply(value, source = this.source) {
    if (source !== this.source) return;
    this.lastValue = { source, value };
    const live = post => post && typeof post === 'object' && !post.kind && post.id && !deletedPosts.has(post.id);
    const incoming = (value?.posts || []).filter(live);
    const current = this.pager.items.filter(live);
    let items = incoming;
    if (current.length && (this.interacted || this.pager.index > 0)) {
      // The user is mid-feed: update what they have, append what's new at the end — never jump.
      const byId = new Map(incoming.map(post => [post.id, post]));
      const kept = current.map(post => byId.get(post.id) || post);
      const known = new Set(kept.map(post => post.id));
      items = [...kept, ...incoming.filter(post => !known.has(post.id))];
    }
    if (this.scope === 'foryou') items = weave(items, this.promo);
    this.pager.setItems(items);
    if (items.length) this.#setStatus(null);
  }

  #emptyCheck(source = this.source) {
    if (source !== this.source) return;
    if (this.pager.items.length || hasFeedPosts(source?.source?.value)) {
      this.#setStatus(null);
      return;
    }
    if (source?.source.error) return this.#setStatus('feedLoadFailed', source.source.error);
    if (!isOnline()) return this.#setStatus('offline');
    this.#setStatus(this.scope === 'following' ? 'emptyFollowing' : this.scope === 'friends' ? 'emptyFriends' : 'empty');
  }

  #trackView(post) {
    const viewerId = auth.userId;
    if (!viewerId || !post?.id || post.kind || post.public_post) return;
    const key = `${viewerId}:${post.id}`;
    this.viewedPosts ||= new Set();
    if (this.viewedPosts.has(key)) return;
    this.viewedPosts.add(key);
    supabase().then(sb => sb.from('mw_post_views')
      .upsert({ post_id: post.id, viewer_id: viewerId }, { onConflict: 'post_id,viewer_id', ignoreDuplicates: true }))
      .then(({ error }) => {
        if (!error) return;
        this.viewedPosts.delete(key);
        console.warn('[feed] post view could not be recorded', error);
      })
      .catch(error => {
        this.viewedPosts.delete(key);
        console.warn('[feed] post view could not be recorded', error);
      });
  }

  #setStatus(kind, error = null) {
    this.statusKind = kind;
    this.status.hidden = this.statusSuppressed || !kind;
    if (!kind) return;
    if (kind === 'loading') { this.status.replaceChildren(h('div', { class: 'skeleton-slide', 'aria-busy': 'true', 'aria-label': t('loading') }, h('i'), h('b'), h('span'))); return; }
    const retryable = kind === 'offline' || kind === 'feedLoadFailed';
    const message = kind === 'feedLoadFailed'
      ? displayText(error?.message).slice(0, 240) || (error?.status ? `HTTP ${error.status}` : '')
      : '';
    this.status.replaceChildren(h('div', { class: 'empty-card' },
      h('p', {}, message || (kind === 'offline' ? t('offline') : t(kind))),
      retryable ? h('button', { class: 'pill-btn', type: 'button', onclick: () => { this.#setStatus('loading'); this.reload(); } }, t('retry')) : null));
  }

  // ---- Slides ----------------------------------------------------------------------------------------------
  #createSlide() {
    const video = h('video', { poster: TRANSPARENT_VIDEO_POSTER, playsinline: true, 'webkit-playsinline': true, loop: true, muted: true, preload: 'none', disablepictureinpicture: true, disableremoteplayback: true });
    const img = h('img', { alt: '', decoding: 'async', draggable: 'false' });
    const slideshowBadge = h('span', { class: 'slideshow-badge', hidden: true, 'aria-hidden': 'true' }, '▧');
    const text = h('div', { class: 'text-card' });
    const paused = h('span', { class: 'paused-badge', html: icon.play, hidden: true });
    const missing = mediaPlaceholder(t('imageUnavailable'));
    missing.hidden = true;
    const media = h('div', { class: 'media', 'data-act': 'media' }, video, img, text, missing, paused, slideshowBadge);
    const avatarNode = h('span', { class: 'avatar' });
    const follow = h('span', { class: 'follow-plus', 'data-act': 'follow', role: 'button', 'aria-label': t('follow'), html: icon.plus });
    const rail = (act, svg, label) => h('button', { class: `rail-btn rail-${act}`, type: 'button', 'data-act': act, 'aria-label': label }, h('span', { class: 'rail-icon', html: svg }), h('b', {}, ''));
    const like = rail('like', icon.heart, 'Like');
    const comment = rail('comment', icon.comment, t('comments'));
    const save = rail('save', icon.bookmark, t('save'));
    const download = rail('download', downloadIcon, t('downloadPost'));
    download.dataset.noSwipe = 'true';
    download.setAttribute('aria-live', 'polite');
    for (const type of ['pointerdown', 'touchstart']) download.addEventListener(type, event => event.stopPropagation());
    download.addEventListener('click', event => {
      event.stopPropagation();
      this.downloadPost(slide, slide._post);
    });
    const gift = rail('gift', icon.gift, t('gift'));
    const share = rail('share', icon.share, t('share'));
    const name = h('button', { class: 'meta-name', type: 'button', 'data-act': 'profile' });
    const caption = h('p', { class: 'meta-caption', 'data-act': 'caption' });
    const seek = h('input', { class: 'video-seek', type: 'range', min: '0', max: '1000', step: '1', value: '0', 'aria-label': 'Seek video' });
    const currentTime = h('span', { class: 'video-time', 'aria-live': 'off' }, '0:00');
    const durationTime = h('span', { class: 'video-time', 'aria-live': 'off' }, '0:00');
    const mute = h('button', { class: 'video-mute', type: 'button', 'aria-label': 'Toggle video sound', 'aria-pressed': String(!playback.muted), onclick: event => {
      event.stopPropagation();
      playback.setMuted(!playback.muted);
    } },
    h('span', { class: 'i-muted', html: icon.muted }),
    h('span', { class: 'i-sound', html: icon.sound }));
    const videoControls = h('div', { class: 'video-controls', 'data-act': 'video-controls', 'data-no-swipe': true }, mute, currentTime, seek, durationTime);
    const stopSeekPropagation = event => event.stopPropagation();
    for (const type of ['pointerdown', 'pointerup', 'touchstart', 'touchend', 'click']) videoControls.addEventListener(type, stopSeekPropagation);
    seek.addEventListener('input', () => {
      if (Number.isFinite(video.duration) && video.duration > 0) video.currentTime = video.duration * Number(seek.value) / 1000;
    });
    const seeking = event => {
      if (event.type === 'pointerdown') {
        slide.classList.add('controls-seeking', 'controls-visible');
        clearTimeout(slide._controlsTimer);
      } else {
        slide.classList.remove('controls-seeking');
        this.#showVideoControls(slide);
      }
    };
    for (const type of ['pointerdown', 'pointerup', 'pointercancel', 'change', 'blur']) seek.addEventListener(type, seeking);
    const formatTime = seconds => {
      if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
      const whole = Math.floor(seconds);
      return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
    };
    const updateSeek = () => {
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      if (document.activeElement !== seek) seek.value = duration ? String(Math.round(video.currentTime / duration * 1000)) : '0';
      currentTime.textContent = formatTime(video.currentTime);
      durationTime.textContent = formatTime(duration);
      seek.setAttribute('aria-valuetext', `${formatTime(video.currentTime)} of ${formatTime(duration)}`);
      seek.style.setProperty('--seek-progress', `${duration ? video.currentTime / duration * 100 : 0}%`);
      seek.disabled = !duration;
    };
    for (const type of ['loadedmetadata', 'durationchange', 'timeupdate', 'seeked']) video.addEventListener(type, updateSeek);
    // Sponsored label + call to action (ads) and the "Suggested for you" card; hidden on normal posts.
    const adBar = h('div', { class: 'ad-bar', hidden: true },
      h('div', { class: 'ad-line' }, h('span', { class: 'ad-tag' }, t('sponsored') || 'Sponsored'),
        h('button', { class: 'ad-hide', type: 'button', 'data-act': 'ad-hide', 'aria-label': 'Not interested' }, '✕')),
      h('button', { class: 'ad-cta', type: 'button', 'data-act': 'ad-cta' }, ''));
    const suggest = h('div', { class: 'suggest-card', hidden: true });
    const slide = h('section', { class: 'slide', 'aria-roledescription': 'slide' },
      media, brandMark(), h('div', { class: 'shade', 'aria-hidden': 'true' }),
      h('aside', { class: 'rail' }, h('div', { class: 'rail-author', 'data-act': 'profile' }, avatarNode, follow), like, comment, save, download, gift, share),
      h('div', { class: 'meta' }, name, caption, adBar), suggest,
      videoControls);
    slide._refs = { video, img, text, paused, missing, slideshowBadge, avatarNode, follow, like, comment, save, download, gift, share, name, caption, videoControls, mute, seek, currentTime, durationTime, adBar, suggest, updateSeek };
    const imagePointers = new Map();
    let imagePinch = null, imageScale = 1, imageX = 0, imageY = 0, suppressImageClickUntil = 0;
    const paintImageZoom = () => {
      const bounds = media.getBoundingClientRect();
      const fit = slide.dataset.fit === 'cover'
        ? Math.max(bounds.width / (img.naturalWidth || bounds.width), bounds.height / (img.naturalHeight || bounds.height))
        : Math.min(bounds.width / (img.naturalWidth || bounds.width), bounds.height / (img.naturalHeight || bounds.height));
      const maxX = Math.max(0, ((img.naturalWidth || bounds.width) * fit * imageScale - bounds.width) / 2);
      const maxY = Math.max(0, ((img.naturalHeight || bounds.height) * fit * imageScale - bounds.height) / 2);
      imageX = Math.max(-maxX, Math.min(maxX, imageX));
      imageY = Math.max(-maxY, Math.min(maxY, imageY));
      img.style.translate = `${imageX}px ${imageY}px`;
      img.style.scale = String(imageScale);
      media.classList.toggle('image-zoomed', imageScale > 1);
    };
    const resetImageZoom = () => {
      imagePointers.clear();
      imagePinch = null;
      imageScale = 1;
      imageX = imageY = 0;
      img.style.translate = '';
      img.style.scale = '';
      media.classList.remove('image-zoomed');
    };
    media.addEventListener('pointerdown', event => {
      if (event.target !== img || img.hidden || !slide._post || mediaKind(slide._post) !== 'image') return;
      imagePointers.set(event.pointerId, { x: event.clientX, y: event.clientY, prevX: event.clientX, prevY: event.clientY });
      media.setPointerCapture?.(event.pointerId);
      if (imagePointers.size > 1) {
        const points = [...imagePointers.values()];
        imagePinch = {
          distance: Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y),
          scale: imageScale, x: imageX, y: imageY,
          centerX: (points[0].x + points[1].x) / 2,
          centerY: (points[0].y + points[1].y) / 2,
        };
        suppressImageClickUntil = performance.now() + 500;
        event.preventDefault();
      }
    });
    media.addEventListener('pointermove', event => {
      const point = imagePointers.get(event.pointerId);
      if (!point) return;
      point.x = event.clientX;
      point.y = event.clientY;
      if (imagePinch) {
        const points = [...imagePointers.values()];
        const distance = Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
        const scale = Math.max(1, Math.min(4, imagePinch.scale * distance / Math.max(1, imagePinch.distance)));
        const centerX = (points[0].x + points[1].x) / 2;
        const centerY = (points[0].y + points[1].y) / 2;
        const bounds = media.getBoundingClientRect();
        const ratio = scale / imagePinch.scale;
        imageScale = scale;
        imageX = imagePinch.x + centerX - imagePinch.centerX + (imagePinch.centerX - bounds.left - bounds.width / 2) * (1 - ratio);
        imageY = imagePinch.y + centerY - imagePinch.centerY + (imagePinch.centerY - bounds.top - bounds.height / 2) * (1 - ratio);
        suppressImageClickUntil = performance.now() + 500;
        paintImageZoom();
        event.preventDefault();
      } else if (imagePointers.size === 1 && imageScale > 1) {
        imageX += point.x - point.prevX;
        imageY += point.y - point.prevY;
        point.prevX = point.x;
        point.prevY = point.y;
        suppressImageClickUntil = performance.now() + 500;
        paintImageZoom();
        event.preventDefault();
      } else {
        point.prevX = point.x;
        point.prevY = point.y;
      }
    });
    const endImagePointer = event => {
      if (!imagePointers.has(event.pointerId)) return;
      if (imagePinch) suppressImageClickUntil = performance.now() + 500;
      imagePointers.delete(event.pointerId);
      if (imagePointers.size < 2) imagePinch = null;
      for (const point of imagePointers.values()) { point.prevX = point.x; point.prevY = point.y; }
    };
    media.addEventListener('pointerup', endImagePointer);
    media.addEventListener('pointercancel', endImagePointer);
    media.addEventListener('click', event => {
      if (performance.now() >= suppressImageClickUntil) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);
    slide._refs.resetImageZoom = resetImageZoom;
    // Portrait media fills the screen; landscape media is letterboxed instead of cropped.
    const fitVideo = (w, h) => { if (w && h) slide.dataset.fit = h >= w * 1.2 ? 'cover' : 'contain'; };
    video.addEventListener('loadedmetadata', () => fitVideo(video.videoWidth, video.videoHeight));
    video.addEventListener('error', () => {
      const post = slide._post;
      if (!post || mediaKind(post) !== 'video' || video.getAttribute('src') !== postMediaUrl(post)) return;
      video.hidden = true;
      video.pause();
      video.removeAttribute('src');
      video.load();
      slide._refs.missing.hidden = false;
    });
    playback.observe(video);
    return slide;
  }

  #bind(slide, post, index = this.pager.index) {
    slide._post = post;
    const r = slide._refs;
    const type = mediaKind(post);
    slide.dataset.type = type;
    if (post.kind) slide.dataset.kind = post.kind; else delete slide.dataset.kind;
    r.adBar.hidden = post.kind !== 'ad';
    r.suggest.hidden = post.kind !== 'suggest';
    for (const action of [r.like, r.comment, r.save, r.gift, r.share, r.follow]) action.hidden = Boolean(post.public_post);
    r.download.hidden = Boolean(post.kind) || type === 'text';
    this.paintDownload(slide, post);
    r.video.hidden = type !== 'video';
    r.img.hidden = type !== 'image';
    r.text.hidden = type !== 'text';
    r.paused.hidden = true;
    r.videoControls.hidden = type !== 'video';
    slide.classList.remove('controls-visible', 'controls-seeking');
    clearTimeout(slide._controlsTimer);
    r.seek.value = '0';
    r.seek.disabled = true;
    r.currentTime.textContent = '0:00';
    r.durationTime.textContent = '0:00';
    r.seek.style.setProperty('--seek-progress', '0%');
    this.#paintMute(slide, playback.muted);
    r.resetImageZoom();
    r.missing.hidden = true;
    r.slideshowBadge.hidden = (post.media?.items?.length || post.media_items?.length || 0) < 2;
    r.slideshowBadge.textContent = `▧ ${post.media?.items?.length || post.media_items?.length || 0}`;
    delete slide.dataset.fit;
    if (type === 'video') {
      const still = poster(postMediaUrl(post), device.mediaWidth);
      r.video.poster = still || TRANSPARENT_VIDEO_POSTER;
      if (r.video.getAttribute('src') === postMediaUrl(post)) r.updateSeek();
    } else r.video.poster = TRANSPARENT_VIDEO_POSTER;
    if (type === 'image') {
      r.img.hidden = false;
      r.img.alt = displayText(post.caption);
      r.img.loading = index === this.pager.index ? 'eager' : 'lazy';
      r.img.decoding = 'async';
      r.img.fetchPriority = index === this.pager.index ? 'high' : 'low';
      const preview = postPreviewUrl(post);
      setImage(r.img, preview, Math.min(720, device.mediaWidth), { quality: device.saveData ? 55 : 66, onFail: () => { if (slide._post !== post) return; r.img.hidden = true; r.missing.hidden = false; } });
    }
    else { r.img.onerror = null; r.img.removeAttribute('src'); }
    r.text.textContent = type === 'text' ? displayText(post.caption) : '';
    paintAvatar(r.avatarNode, post.author, 40);
    const authorName = displayText(post.author.username) || displayText(post.author.name);
    r.name.textContent = authorName ? `@${authorName}` : t('profile');
    r.caption.textContent = type === 'text' ? '' : displayText(post.caption);
    r.caption.classList.remove('open');
    this.#paintCounts(slide, post);
    this.#paintFollow(slide, post);
    if (post.kind === 'ad') {
      r.name.textContent = displayText(post.ad.business) || displayText(post.ad.title);
      r.caption.textContent = [post.ad.title && post.ad.business ? displayText(post.ad.title) : '', displayText(post.ad.description)].filter(Boolean).join(' — ');
      r.adBar.querySelector('.ad-cta').textContent = `${displayText(post.ad.ctaLabel) || t('learnMore') || 'Learn more'} ›`;
      r.adBar.querySelector('.ad-cta').hidden = !post.ad.destination;
    }
    if (post.kind === 'suggest') { r.name.textContent = ''; r.caption.textContent = ''; this.#paintSuggest(slide); }
  }

  #paintSuggest(slide) {
    const people = this.promo.people.filter(person => !profiles.isFollowing(person.id) && !profiles.isRequested(person.id)).slice(0, 6);
    const title = t('suggestedForYou') || 'Suggested for you';
    slide._refs.suggest.replaceChildren(h('b', { class: 'suggest-title' }, title),
      people.length ? h('div', { class: 'suggest-grid' }, ...people.map(person => h('div', { class: 'suggest-person' },
        h('button', { class: 'suggest-face', type: 'button', 'data-act': 'suggest-profile', 'data-uid': person.id }, avatar(person, 64)),
        h('b', {}, displayText(person.name)), h('small', { class: 'muted' }, person.mutual ? `${count(person.mutual)} ${t('followers').toLowerCase()}` : displayText(person.username) ? `@${displayText(person.username)}` : ''),
        h('button', { class: 'pill-btn hot', type: 'button', 'data-act': 'suggest-follow', 'data-uid': person.id }, t('follow')))))
        : h('p', { class: 'muted center' }, '✓'));
  }

  #paintMute(slide, muted) {
    const button = slide._refs?.mute;
    if (!button) return;
    button.classList.toggle('is-muted', muted);
    button.setAttribute('aria-pressed', String(!muted));
  }

  #paintCounts(slide, post) {
    slide._post = post;
    const r = slide._refs;
    r.like.classList.toggle('on', !!post.liked);
    r.like.setAttribute('aria-pressed', String(!!post.liked));
    r.like.querySelector('b').textContent = count(post.likes);
    r.comment.querySelector('b').textContent = count(post.comments);
    r.save.classList.toggle('on', !!post.saved);
    r.save.setAttribute('aria-pressed', String(!!post.saved));
    r.save.querySelector('b').textContent = '';
    r.gift.querySelector('b').textContent = '';
    r.share.querySelector('b').textContent = '';
  }

  #paintFollow(slide, post) {
    if (!post) return;
    if (post.kind) { slide._refs.follow.hidden = true; return; }
    if (post.public_post) { slide._refs.follow.hidden = true; return; }
    const own = post.author.id === auth.userId;
    slide._refs.follow.hidden = own || profiles.isFollowing(post.author.id) || profiles.isRequested(post.author.id);
  }

  #release(slide) {
    clearTimeout(slide._controlsTimer);
    slide.classList.remove('controls-visible', 'controls-seeking');
    playback.source(slide._refs.video, null, 99);
    if (device.lowEnd) slide._refs.img.removeAttribute('src');
  }

  /** Attaches video sources only around the active slide. */
  #sources(mounted) {
    const active = this.pager.index;
    mounted.forEach((slide, index) => {
      const post = slide._post;
      const url = post && mediaKind(post) === 'video' ? postMediaUrl(post) : null;
      playback.source(slide._refs.video, url, index - active, { saveData: device.saveData || device.slowNetwork });
    });
  }

  #showVideoControls(slide) {
    slide.classList.add('controls-visible');
    clearTimeout(slide._controlsTimer);
    slide._controlsTimer = setTimeout(() => {
      if (!slide._refs.videoControls.contains(document.activeElement) && !slide.classList.contains('controls-seeking')) {
        slide.classList.remove('controls-visible');
      }
    }, 2600);
  }

  // ---- Interaction -----------------------------------------------------------------------------------------
  #bindEvents() {
    let lastTap = 0, tapTimer = 0;
    this.surface.addEventListener('click', event => {
      const target = event.target.closest('[data-act]');
      const slide = event.target.closest('.slide');
      const post = slide?._post;
      if (!target || !post) return;
      const act = target.dataset.act;
      if (post.public_post) {
        if (act === 'profile') {
          event.stopPropagation();
          this.hooks.openProfile({
            id: post.profile_owner_id || post.author_id || post.user_id || post.owner_id || post.author?.id,
            username: post.profile_username || post.username || post.handle || post.author_username || post.author_handle,
            name: post.author_name || post.author?.name,
            avatar: post.author?.avatar,
          });
          return;
        }
        if (act === 'media') {
          if (mediaKind(post) === 'video') this.#tap(slide);
          else this.hooks.openPost?.(post);
        }
        return;
      }
      if (post.kind) {
        if (act === 'ad-cta' || (act === 'media' && post.kind === 'ad' && mediaKind(post) !== 'video' && post.ad.destination)) {
          event.stopPropagation();
          adClick(post.ad);
          if (/^https?:\/\//i.test(post.ad.destination || '')) window.open(post.ad.destination, '_blank', 'noopener');
          return;
        }
        if (act === 'ad-hide') {
          event.stopPropagation();
          dismissAd(post.ad);
          this.promo = { ...this.promo, ads: this.promo.ads.filter(ad => ad.id !== post.ad.id) };
          this.pager.next?.();
          setTimeout(() => this.lastValue && this.#apply(this.lastValue.value, this.lastValue.source), 350);
          return;
        }
        const uid = target.dataset.uid;
        if (act === 'suggest-follow' && uid) { event.stopPropagation(); if (this.hooks.requireLogin()) actions.follow(uid, true).catch(error => toast(displayText(error?.message) || t('retry'))); return; }
        if (act === 'suggest-profile' && uid) { event.stopPropagation(); const person = this.promo.people.find(p => p.id === uid); this.hooks.openProfile(person || { id: uid }); return; }
        if (act === 'media' && mediaKind(post) === 'video') this.#tap(slide);
        return;
      }
      if (act === 'media') {
        const now = event.timeStamp;
        if (now - lastTap < DOUBLE_TAP_MS) {
          clearTimeout(tapTimer); lastTap = 0;
          this.#burst(slide, event.clientX, event.clientY);
          if (!post.liked) this.#like(post, true);
          return;
        }
        lastTap = now;
        tapTimer = setTimeout(() => this.#tap(slide), DOUBLE_TAP_MS);
        return;
      }
      event.stopPropagation();
      if (act === 'like') this.#like(post, !post.liked);
      else if (act === 'save') { if (this.hooks.requireLogin()) actions.save(post, !post.saved).catch(error => this.#actionFailed(error)); }
      else if (act === 'follow') { if (this.hooks.requireLogin()) actions.follow(post.author.id, true).catch(error => toast(displayText(error?.message) || t('retry'))); }
      else if (act === 'comment') this.hooks.openComments(post);
      else if (act === 'gift') { if (this.hooks.requireLogin()) this.hooks.openGifts({ postId: post.id, to: post.author }); }
      else if (act === 'share') this.#share(post);
      else if (act === 'profile') this.hooks.openProfile(post.author);
      else if (act === 'caption') target.classList.toggle('open');
    });
  }

  #tap(slide) {
    const post = slide._post;
    if (!post) return;
    const kind = mediaKind(post);
    // Photos open full size in the post popup with pinch zoom, comments and likes.
    if (kind === 'image') { if (slide._refs.missing.hidden) this.hooks.openPost?.(post); return; }
    if (kind !== 'video') return;
    const video = slide._refs.video;
    this.#showVideoControls(slide);
    if (playback.muted) { playback.setMuted(false); if (video.paused) playback.toggle(video); return; }
    const playing = playback.toggle(video);
    slide._refs.paused.hidden = playing;
  }

  #like(post, on) {
    if (!this.hooks.requireLogin()) return;
    if (navigator.vibrate && on) navigator.vibrate(8);
    actions.like(post, on).then(result => { if (result === 'queued') toast(t('queued')); }).catch(error => this.#actionFailed(error));
  }

  #actionFailed(error) {
    if (error?.status === 401 || !auth.signedIn()) { this.hooks.requireLogin(true); return; }
    toast(displayText(error?.message) || t('retry'));
  }

  #burst(slide, x, y) {
    const rect = slide.getBoundingClientRect();
    const heart = h('span', { class: 'burst', html: icon.heart, style: `left:${x - rect.left}px;top:${y - rect.top}px;--r:${Math.round(Math.random() * 30 - 15)}deg` });
    heart.addEventListener('animationend', () => heart.remove(), { once: true });
    slide.append(heart);
  }

  async #share(post) {
    const url = `${location.origin}/share/${encodeURIComponent(post.id)}`;
    openShare({ title: displayText(post.author?.name) || 'MilkyWay', text: displayText(post.caption).slice(0, 120), url });
  }
}
