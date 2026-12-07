// MilkyWay app entry.
//
// Startup budget (what happens before the first frame of content):
//   1. index.html paints the shell (static HTML + one CSS file) — no blocking scripts, no network.
//   2. This module reads the session from localStorage (sync) and the feed from IndexedDB (~10–30 ms).
//   3. The cached feed renders; video #1 starts. Network refresh, supabase-js, LiveKit and every sheet load later,
//      in the background or on first use.
import { auth, isOnline, supabase, AUTHENTICATION_REQUIRED_EVENT } from './core/net.js';
import { bus, idle } from './core/events.js';
import { applyTranslations, t } from './core/i18n.js';
import { authErrorMessage } from './core/auth-errors.js';
import { FeedView } from './ui/feed-view.js';
import { playback } from './ui/playback.js';
import { toast } from './ui/dom.js';
import { profiles } from './data/profiles.js';
import { fetchSharedPost } from './data/feed.js';
import { startUpdateCheck } from './core/update-check.js';
import { initPushNotifications } from './core/push.js';
import { authMetadataDisplayName, registrationIdentity } from './data/usernames.js';

// Conversation-room links belong to a screen that is not in this shell yet. Call links (#call=<id>) open the call screen.
const comingSoon = hash => /^#live=mw-conversation-/.test(hash);
const callLink = hash => /^#call=([a-f0-9-]{36})/i.exec(hash)?.[1] || null;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const soon = () => toast(t('soon'));

const $ = id => document.getElementById(id);
const shell = document.documentElement;
addEventListener('mw:auth-callback-error', event => {
  toast(authErrorMessage(event.detail || {}));
});
addEventListener('mw:password-recovery', () => {
  import('./ui/password-sheet.js')
    .then(({ openPasswordSheet }) => openPasswordSheet({ recovery: true }))
    .catch(error => {
      console.error('[auth] password recovery form could not be opened', error);
      toast(t('authGenericError'));
    });
});
const hasOpenSheet = () => [...document.querySelectorAll('.sheet-layer')].some(layer => !layer.hidden);
const syncPlayback = () => playback.suspend(shell.dataset.view !== 'home'
  || hasOpenSheet() || Boolean(document.querySelector('.pv-layer:not([hidden])')));
document.addEventListener('mw:sheetchange', syncPlayback);

// ---- Lazily created panels (code downloads on first use) -------------------------------------------------
const lazy = loader => {
  let value;
  const get = () => {
    if (!value) {
      value = Promise.resolve().then(loader).catch(error => {
        value = null;
        throw error;
      });
    }
    return value;
  };
  get.loaded = () => Boolean(value);
  return get;
};
const authSheet = lazy(() => import('./ui/auth-sheet.js').then(m => new m.AuthSheet()));
const commentsSheet = lazy(() => import('./ui/comments-sheet.js').then(m => new m.CommentsSheet({ requireLogin })));
const giftTray = lazy(() => import('./ui/gift-tray.js').then(m => new m.GiftTray({
  onTopUp: () => novaMenu().then(menu => menu.openWallet()),
})));
const inboxView = lazy(() => import('./ui/inbox-view.js').then(m => new m.InboxView()));
const walkieView = lazy(() => import('./ui/walkie-talkie.js').then(m => new m.WalkieTalkieView($('walkieView'))));
const isAdminProfile = profile => Boolean(
  auth.user?.app_metadata?.is_admin === true
  || auth.user?.app_metadata?.role === 'admin'
  || (String(profile?.id || '') === String(auth.userId || '') && profile?.is_admin === true)
);
const followersView = lazy(() => import('./ui/followers-view.js').then(m => new m.FollowersView({
  openProfile,
  openLive: room => showLive(room),
  requireLogin,
})));
const notificationsView = lazy(() => import('./ui/notifications-view.js').then(m => new m.NotificationsView({
  onOpenLive: room => showLive(room),
  onOpenMessage: peerId => { if (requireLogin()) inboxView().then(view => view.openWith({ id: peerId })); },
  onOpenPost: id => fetchSharedPost(id).then(openPost).catch(error => toast(error?.message || t('imageUnavailable'))),
  onOpenCall: callId => callView().then(calls => calls.handleNotification(callId)),
})));
const callView = lazy(() => import('./ui/call-view.js').then(m => m.calls));
const novaMenu = lazy(() => import('./ui/settings-view.js').then(m => new m.NovaMenu({
  onSignedOut: showHome,
  openGoLive,
  openProfilePhoto: file => {
    if (!requireLogin()) return;
    profileView().then(view => view.openForPhoto(file)).catch(error => toast(error?.message || t('photoUploadFailed')));
  },
  openStudioPost: post => {
    if (!post) { openCreate(); return; }
    postViewer().then(viewer => viewer.open([post], 0, { own: true }));
  },
})));
let profileNavContext = null;
const profileView = lazy(() => import('./ui/profile-view.js').then(m => new m.ProfileView({
  requireLogin, openCreate, openComments, isAdmin: isAdminProfile,
  onOpen: () => {
    if (profileNavContext === null) {
      profileNavContext = { nav: document.querySelector('.nav-btn[aria-current]')?.dataset.nav || null };
    }
    document.querySelectorAll('.nav-btn').forEach(button => button.toggleAttribute('aria-current', button.dataset.nav === 'me'));
  },
  onClose: () => {
    if (!profileNavContext) return;
    const previousNav = profileNavContext.nav;
    profileNavContext = null;
    const activeNav = document.querySelector('.nav-btn[aria-current]')?.dataset.nav;
    if (activeNav === 'me') {
      document.querySelectorAll('.nav-btn').forEach(button => button.toggleAttribute('aria-current', Boolean(previousNav) && button.dataset.nav === previousNav));
    }
  },
  openMenu: profile => novaMenu().then(menu => menu.open(profile)),
  openChat: person => { if (requireLogin()) inboxView().then(view => view.openWith(person)); },
  openFollowers: (person, options) => followersView().then(view => view.open(person, options)),
  openActivity: person => followersView().then(view => view.open(person, { mode: 'activity' })),
  openNotifications: () => notificationsView().then(view => view.open()),
})));
const profileSearch = lazy(() => import('./ui/profile-search.js').then(m => new m.ProfileSearch({ openProfile })));
const composeSheet = lazy(() => import('./ui/compose-sheet.js').then(m => new m.ComposeSheet({ onGoLive: openGoLive })));
// Full-size post popup for photos tapped in the Orbit feed (the same viewer the Nova grid uses).
const postViewer = lazy(() => import('./ui/post-viewer.js').then(m => new m.PostViewer({
  requireLogin,
  openComments,
})));
function openPost(post) {
  if (!post) return;
  playback.suspend(true);
  postViewer().then(viewer => {
    // A copy: the popup keeps its own counts; likes still go through the shared feed actions.
    viewer.open([{ ...post, _counted: true }], 0, { own: false, onClose: syncPlayback });
  }).catch(() => { syncPlayback(); toast(t('imageUnavailable')); });
}
let ambientLiveSession = null;
let ambientLiveRequest = 0;
let ambientLiveMuted = true;
const ambientControls = $('liveAmbientControls');
const ambientMuteButton = $('liveAmbientMute');
const ambientCloseButton = $('liveAmbientClose');
function paintAmbientControls() {
  const active = !!ambientLiveSession;
  if (ambientControls) ambientControls.hidden = !active;
  if (ambientCloseButton) {
    ambientCloseButton.setAttribute('aria-label', t('liveClosePreview'));
    ambientCloseButton.title = t('liveClosePreview');
  }
  if (!ambientMuteButton) return;
  ambientMuteButton.textContent = ambientLiveMuted ? '◖' : '◖))';
  ambientMuteButton.setAttribute('aria-label', t(ambientLiveMuted ? 'liveUnmutePreview' : 'liveMutePreview'));
  ambientMuteButton.title = t(ambientLiveMuted ? 'liveUnmutePreview' : 'liveMutePreview');
  ambientMuteButton.setAttribute('aria-pressed', String(!ambientLiveMuted));
}
async function listenLive(live) {
  if (!requireLogin()) throw new Error(t('signInToContinue'));
  if (!live?.room) throw new Error(t('liveUnavailable'));
  const request = ++ambientLiveRequest;
  if (ambientLiveSession?.live.room === live.room) {
    ambientLiveMuted = false;
    await ambientLiveSession.setAudioMuted(false);
    paintAmbientControls();
    return;
  }
  const previous = ambientLiveSession;
  ambientLiveSession = null;
  paintAmbientControls();
  await previous?.leave();
  const { LiveSession } = await import('./ui/live-session.js');
  if (request !== ambientLiveRequest || shell.dataset.view !== 'home') return;
  const session = new LiveSession(live, { audioOnly: true });
  ambientLiveSession = session;
  ambientLiveMuted = false;
  session.setAudioMuted(ambientLiveMuted);
  paintAmbientControls();
  try {
    await session.join();
    if (request === ambientLiveRequest && ambientLiveSession === session) session.setAudioMuted(ambientLiveMuted);
  } catch (error) {
    if (ambientLiveSession === session) {
      ambientLiveSession = null;
      paintAmbientControls();
    }
    await session.leave();
    if (request !== ambientLiveRequest) return;
    throw error;
  }
}
function takeAmbientSession(room) {
  const session = ambientLiveSession;
  if (!session) return null;
  ambientLiveSession = null;
  ambientLiveRequest++;
  paintAmbientControls();
  if (session.live.room === room) return session;
  void session.leave();
  return null;
}
ambientMuteButton?.addEventListener('click', () => {
  if (!ambientLiveSession) return;
  ambientLiveMuted = !ambientLiveMuted;
  ambientLiveSession.setAudioMuted(ambientLiveMuted).catch(error => {
    console.warn('[live] audio preview playback could not be updated', error);
    toast(t('liveAudioUnavailable'));
  });
  paintAmbientControls();
});
ambientCloseButton?.addEventListener('click', () => {
  const session = ambientLiveSession;
  ambientLiveSession = null;
  ambientLiveRequest++;
  paintAmbientControls();
  void session?.leave();
});
bus.on('auth', () => {
  if (auth.signedIn()) return;
  const session = ambientLiveSession;
  ambientLiveSession = null;
  ambientLiveRequest++;
  paintAmbientControls();
  void session?.leave();
});
playback.onMute(muted => {
  if (!ambientLiveSession) return;
  ambientLiveMuted = muted;
  ambientLiveSession.setAudioMuted(muted).catch(error => console.warn('[live] ambient audio mute could not be applied', error));
  paintAmbientControls();
});
const discoveryView = lazy(() => import('./ui/discovery-view.js').then(m => new m.DiscoveryView($('exploreView'), { openProfile, openPost })));
const liveView = lazy(() => import('./ui/live-view.js').then(m => new m.LiveView($('liveView'), {
  requireLogin, openProfile, onClose: () => showHome(),
  onPreliveClose: syncPlayback,
  openRoom: room => showLive(room),
  listenLive,
  takeAmbientSession,
  openStudio: view => composeSheet().then(sheet => sheet.open(view)),
  openServiceStudio: () => novaMenu().then(menu => menu.openStudioSection('business')),
  openGifts: target => giftTray().then(tray => tray.open(target)),
})));

function requireLogin(force = false) {
  if (!force && auth.signedIn()) return true;
  const reason = auth.hasSession() ? 'signin' : 'signup';
  dispatchEvent(new CustomEvent(AUTHENTICATION_REQUIRED_EVENT, { detail: { reason } }));
  return false;
}
function openComments(post) {
  if (!requireLogin()) return;
  commentsSheet().then(sheet => sheet.open(post));
}
window.addEventListener(AUTHENTICATION_REQUIRED_EVENT, event => {
  const reason = event.detail?.reason;
  const mode = reason === 'signin' ? 'signin' : 'signup';
  authSheet().then(sheet => sheet.open(mode)).catch(error => {
    console.error('[auth] sign-up prompt could not be opened', error);
    toast(error?.message || t('signInToContinue'));
  });
});
// Any author (feed / Lives) or, with no argument, the signed-in user's own profile.
async function openProfile(person = null, options = {}) {
  if (!requireLogin()) return false;
  let stage = 'resolve-profile';
  let profile = null;
  try {
    let candidate = null;
    if (person && typeof person === 'object' && !Array.isArray(person)) candidate = { ...person };
    else if (typeof person === 'string') {
      candidate = /^[a-f0-9-]{36}$/i.test(person.trim()) ? { id: person.trim() } : { username: person };
    } else if (typeof person === 'number') candidate = { id: person };
    const idValue = [candidate?.id, candidate?.profile_owner_id, candidate?.author_id, candidate?.user_id, candidate?.owner_id,
      candidate?.author?.id, candidate?.owner?.id]
      .find(value => (typeof value === 'string' || typeof value === 'number')
        && String(value).trim() && !/^(?:null|undefined)$/i.test(String(value).trim()));
    const personId = idValue == null ? '' : String(idValue).trim();
    const handleValue = [candidate?.username, candidate?.handle, candidate?.profile_username,
      candidate?.author_username, candidate?.author_handle, candidate?.author?.username, candidate?.owner?.username]
      .find(value => typeof value === 'string' && value.trim() && !/^(?:null|undefined)$/i.test(value.trim()));
    const handle = typeof handleValue === 'string' ? handleValue.trim().replace(/^@+/, '').toLowerCase() : '';
    if (person != null && !personId && (!handle || /^(?:null|undefined)$/i.test(handle))) {
      console.warn('[profile] Could not open profile: missing profile ID and username.', person);
      toast(t('noResults'));
      return false;
    }
    profile = person != null
      ? { ...candidate, ...(personId ? { id: personId } : {}), ...(handle ? { username: handle } : {}) }
      : null;
    stage = 'load-profile-view';
    const view = await profileView();
    stage = 'open-profile-view';
    await view.open(profile, options);
    return true;
  } catch (error) {
    console.error(`[profile] Could not open profile during ${stage}.`, error, error?.stack || new Error().stack, { person, profile });
    toast(t('profileOpenFailed'));
    return false;
  }
}
function openCreate() {
  if (requireLogin()) composeSheet().then(sheet => sheet.open());
}
function openLiveDirectory() {
  liveView().then(view => view.openDirectory()).catch(error => {
    console.error('[live] directory could not be opened', error);
    toast(t('liveUnavailable'));
  });
}

// ---- Feed ---------------------------------------------------------------------------------------------------
const feedView = new FeedView($('feedView'), {
  requireLogin,
  openProfile,
  beginProfileTransition: (person, transition) => profileView()
    .then(view => view.openInteractive(person, transition)),
  beginFollowersTransition: (person, transition) => followersView()
    .then(view => view.openInteractive(person, transition)),
  openFollowers: (person, options) => followersView().then(view => view.open(person, options)),
  openComments,
  openGifts: target => giftTray().then(tray => tray.open(target)),
  openPost,
});

const savedScope = localStorage.getItem('mw_core_scope');
let scope = savedScope === 'community' ? 'community'
  : auth.signedIn() && ['following', 'friends'].includes(savedScope) ? savedScope : 'foryou';
const friendsMenu = $('friendsMenu');
const friendsMenuToggle = $('friendsMenuToggle');
function setFriendsMenuOpen(open) {
  friendsMenu.hidden = !open;
  friendsMenuToggle.setAttribute('aria-expanded', String(open));
}
function closeFriendsMenu() {
  if (!friendsMenu.hidden) setFriendsMenuOpen(false);
}
function setScope(next) {
  if (!['foryou', 'following', 'friends', 'community'].includes(next)) return;
  scope = next;
  try { localStorage.setItem('mw_core_scope', next); } catch {}
  document.querySelectorAll('.scope-tabs [role="tab"]').forEach(button => {
    button.setAttribute('aria-selected', String(button.dataset.scope === next
      || (next === 'community' && button.dataset.scope === 'friends')));
  });
  document.querySelectorAll('[data-friends-option]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.scope === next));
  });
  closeFriendsMenu();
  feedView.show(next);
}
friendsMenuToggle.addEventListener('click', () => setFriendsMenuOpen(friendsMenu.hidden));
friendsMenuToggle.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  closeFriendsMenu();
  friendsMenuToggle.focus();
});

// ---- Views ------------------------------------------------------------------------------------------------
function setNav(name) {
  document.querySelectorAll('.nav-btn').forEach(button => button.toggleAttribute('aria-current', button.dataset.nav === name));
}
function showHome() {
  if (liveView.loaded()) liveView().then(view => view.close());
  if (walkieView.loaded()) walkieView().then(view => view.close());
  $('liveView').hidden = true;
  $('exploreView').hidden = true;
  $('walkieView').hidden = true;
  $('feedView').hidden = false;
  shell.dataset.view = 'home';
  syncPlayback();
  setNav('home');
  if (location.hash.startsWith('#live')) history.replaceState(null, '', location.pathname);
  feedView.focus();
}
function showLive(room = null) {
  if (!requireLogin()) return;
  if (walkieView.loaded()) walkieView().then(view => view.close());
  $('feedView').hidden = true;
  $('exploreView').hidden = true;
  $('walkieView').hidden = true;
  $('liveView').hidden = false;
  shell.dataset.view = 'live';
  syncPlayback();
  setNav('live');
  if (!location.hash.startsWith('#live')) history.pushState({ live: true }, '', room ? `#live=${encodeURIComponent(room)}` : '#live');
  liveView().then(view => view.open(room));
}
function openGoLive() {
  if (!requireLogin()) return;
  liveView().then(view => {
    if (window.isSecureContext && navigator.mediaDevices?.getUserMedia) playback.suspend(true);
    view.openGoLive();
  }).catch(error => {
    console.error('[live] studio could not be opened', error);
    syncPlayback();
    toast(error?.message || t('liveUnavailable'));
  });
}
function showExplore() {
  if (liveView.loaded()) liveView().then(view => view.close());
  if (walkieView.loaded()) walkieView().then(view => view.close());
  if (location.hash.startsWith('#live')) history.replaceState(null, '', location.pathname + location.search);
  $('feedView').hidden = true;
  $('liveView').hidden = true;
  $('walkieView').hidden = true;
  $('exploreView').hidden = false;
  shell.dataset.view = 'explore';
  syncPlayback();
  setNav('explore');
  discoveryView().then(view => view.open()).catch(error => {
    console.error('[explore] discovery view could not be opened', error);
    toast(t('exploreLoadFailed'));
  });
}
function showWalkie(person = null) {
  if (!requireLogin()) return;
  if (liveView.loaded()) liveView().then(view => view.close());
  if (location.hash.startsWith('#live')) history.replaceState(null, '', location.pathname + location.search);
  $('feedView').hidden = true;
  $('liveView').hidden = true;
  $('exploreView').hidden = true;
  $('walkieView').hidden = false;
  shell.dataset.view = 'walkie';
  syncPlayback();
  setNav('walkie');
  walkieView().then(view => view.open(person)).catch(error => {
    console.error('[walkie] page could not be opened', error);
    toast(error?.message || t('walkieLoadFailed'));
  });
}
addEventListener('mw:open-walkie', event => showWalkie(event.detail || null));

function openNotificationUrl(value) {
  let target;
  try { target = new URL(value, location.href); }
  catch { return; }
  if (target.origin !== location.origin || target.pathname !== '/milkyway/') return;
  const call = callLink(target.hash);
  if (call || target.hash.startsWith('#live')) {
    history.pushState(null, '', `${target.pathname}${target.search}${target.hash}`);
    route();
    return;
  }
  const params = new URLSearchParams(target.search);
  const peerId = params.get('message');
  const postId = params.get('post');
  const profileId = params.get('profile');
  const routedKey = UUID.test(peerId || '') ? 'message'
    : UUID.test(postId || '') ? 'post'
      : UUID.test(profileId || '') ? 'profile' : '';
  if (!routedKey) { showHome(); return; }
  params.delete(routedKey);
  const query = params.toString();
  history.pushState(null, '', target.pathname + (query ? `?${query}` : ''));
  if (shell.dataset.view !== 'home') showHome();
  if (routedKey === 'message') {
    if (requireLogin()) inboxView().then(view => view.openWith({ id: peerId }));
  } else if (routedKey === 'post') {
    fetchSharedPost(postId).then(openPost).catch(error => toast(error?.message || t('imageUnavailable')));
  } else {
    openProfile({ id: profileId });
  }
}

let swipeBackStart = null;
const swipeBackBlocked = (target, panel) => {
  if (target.closest?.('button, a, input, textarea, select, [contenteditable="true"], .sheet-grip, .profile-tabs, .profile-toolbar, .connections-tabs, .connection-previews, [data-horizontal-carousel]')) return true;
  for (let node = target; node && node !== panel; node = node.parentElement) {
    if (node.hasAttribute('data-no-swipe') && !node.classList.contains('connections-content')) return true;
  }
  return false;
};
const beginSwipeBack = event => {
  swipeBackStart = null;
  if ((event.pointerType === 'mouse' && event.button !== 0) || event.isPrimary === false) return;
  const panel = event.target.closest?.('.sheet.profile-sheet, .sheet.connections-sheet');
  const layer = panel?.closest('.sheet-layer');
  if (!panel || layer?.hidden || swipeBackBlocked(event.target, panel)) return;
  swipeBackStart = {
    panel,
    pointerId: event.pointerId,
    x: event.clientX,
    y: event.clientY,
    time: event.timeStamp,
    axis: null,
  };
};
const trackSwipeBack = event => {
  if (!swipeBackStart || event.pointerId !== swipeBackStart.pointerId) return;
  const dx = Math.abs(event.clientX - swipeBackStart.x);
  const dy = Math.abs(event.clientY - swipeBackStart.y);
  if (!swipeBackStart.axis && Math.max(dx, dy) >= 10) {
    if (dy > dx * 1.15) swipeBackStart = null;
    else if (dx >= dy * 1.25) swipeBackStart.axis = 'x';
  }
};
const swallowSwipeClick = event => {
  event.stopImmediatePropagation();
  event.preventDefault();
};
const finishSwipeBack = event => {
  if (!swipeBackStart || event.pointerId !== swipeBackStart.pointerId) return;
  const { panel, x, y, time, axis } = swipeBackStart;
  swipeBackStart = null;
  if (axis !== 'x') return;
  const dx = event.clientX - x;
  const dy = event.clientY - y;
  const distance = Math.abs(dx);
  if (!distance || distance < Math.abs(dy) * 1.35) return;
  const threshold = Math.max(56, panel.clientWidth * 0.18);
  const velocity = distance / Math.max(1, event.timeStamp - time);
  if (distance < threshold && (distance < 44 || velocity < 0.45)) return;
  const direction = dx < 0 ? 'left' : 'right';
  let returnToOrbit = null;
  if (panel.classList.contains('profile-sheet') && direction === 'left') {
    returnToOrbit = () => profileView().then(view => view.close());
  } else if (panel.classList.contains('connections-sheet') && direction === 'right') {
    returnToOrbit = () => followersView().then(view => view.sheet.close());
  }
  if (!returnToOrbit) return;
  document.addEventListener('click', swallowSwipeClick, { capture: true, once: true });
  setTimeout(() => document.removeEventListener('click', swallowSwipeClick, { capture: true }), 60);
  returnToOrbit();
};
const cancelSwipeBack = event => {
  if (event.pointerId === swipeBackStart?.pointerId) swipeBackStart = null;
};
document.addEventListener('pointerdown', beginSwipeBack, { capture: true, passive: true });
document.addEventListener('pointermove', trackSwipeBack, { capture: true, passive: true });
document.addEventListener('pointerup', finishSwipeBack, { capture: true, passive: true });
document.addEventListener('pointercancel', cancelSwipeBack, { capture: true, passive: true });

function route() {
  const params = new URLSearchParams(location.search);
  const sharedProfileId = params.get('profile');
  if (/^[a-f0-9-]{36}$/i.test(sharedProfileId || '')) {
    params.delete('profile');
    const query = params.toString();
    history.replaceState(null, '', location.pathname + (query ? `?${query}` : '') + location.hash);
    openProfile({ id: sharedProfileId });
  }
  const messagePeerId = params.get('message');
  if (UUID.test(messagePeerId || '')) {
    params.delete('message');
    const query = params.toString();
    history.replaceState(null, '', location.pathname + (query ? `?${query}` : '') + location.hash);
    if (requireLogin()) inboxView().then(view => view.openWith({ id: messagePeerId }));
  }
  const call = callLink(location.hash);
  if (call) {
    const params = new URLSearchParams(location.search);
    const action = params.get('do') || '';
    params.delete('do');
    const query = params.toString();
    history.replaceState(null, '', location.pathname + (query ? `?${query}` : ''));
    if (requireLogin()) callView().then(calls => calls.handleNotification(call, action));
  }
  if (comingSoon(location.hash)) { history.replaceState(null, '', location.pathname + location.search); soon(); }
  const hash = decodeURIComponent(location.hash.slice(1));
  if (hash.startsWith('live')) showLive(hash.split('=')[1] || null);
  else if (shell.dataset.view === 'live') showHome();
}
addEventListener('popstate', route);
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', ({ data }) => {
    if (data?.type === 'mw-notification-click' && typeof data.url === 'string') {
      openNotificationUrl(data.url);
    } else if (data?.type === 'mw-open-live' && data.url) {
      const hash = new URL(data.url).hash;
      if (comingSoon(hash)) soon();
      else { history.pushState(null, '', hash); route(); }
    } else if (data?.type === 'mw-call-push' || data?.type === 'mw-call-action') {
      const id = data.callId || data.call?.id || data.id || callLink(new URL(data.url || location.href, location.href).hash);
      if (auth.signedIn()) callView().then(calls => (id ? calls.handleNotification(String(id), data.action || '', data) : calls.watch()));
    }
  });
}

document.addEventListener('click', event => {
  const target = event.target.closest('[data-scope], [data-nav], #liveEntry, #profileSearch, #friendsMenuToggle');
  if (!target) { closeFriendsMenu(); return; }
  if (target.id === 'friendsMenuToggle') return;
  closeFriendsMenu();
  if (target.dataset.scope) { if (shell.dataset.view !== 'home') showHome(); setScope(target.dataset.scope); return; }
  if (target.id === 'liveEntry') { showLive(); return; }
  if (target.id === 'profileSearch') { profileSearch().then(view => view.open()); return; }
  const nav = target.dataset.nav;
  if (nav === 'home') { if (shell.dataset.view === 'home') feedView.reload(); else showHome(); }
  else if (nav === 'explore') showExplore();
  else if (nav === 'create') openCreate();
  else if (nav === 'inbox') {
    try {
      if (requireLogin()) inboxView().then(view => view.open()).catch(error => {
        console.error('[messages] InboxView failed to load or open', error);
        toast(error?.message || t('retry'));
      });
    } catch (error) {
      console.error('[messages] InboxView click handler failed', error);
      toast(error?.message || t('retry'));
    }
  }
  else if (nav === 'walkie') showWalkie();
  else if (nav === 'me') openProfile();
});

// ---- Connectivity + account changes ----------------------------------------------------------------------
let reconnectTimer = 0;
let reconnectAttempt = 0;
let reconnectInFlight = null;
const reconnectDelays = [0, 1500, 4000, 10_000, 30_000];
bus.on('offline', () => {
  $('netBanner').hidden = false;
  $('netBanner').textContent = t('offline');
  clearTimeout(reconnectTimer);
  reconnectTimer = 0;
  reconnectAttempt = 0;
  scheduleConnectivityRefresh();
});
function scheduleConnectivityRefresh() {
  if (document.visibilityState !== 'visible' || reconnectTimer || reconnectInFlight) return;
  const delay = reconnectDelays[Math.min(reconnectAttempt, reconnectDelays.length - 1)];
  reconnectTimer = setTimeout(() => {
    reconnectTimer = 0;
    if (document.visibilityState !== 'visible') return;
    let retryReconnect = false;
    reconnectInFlight = (async () => {
      try {
        const [liveData, feedData, presenceData] = await Promise.all([
          import('./data/live.js'),
          import('./data/feed.js'),
          import('./data/presence.js'),
        ]);
        const activeFeed = feedView.source;
        const tasks = [
          activeFeed?.refresh(),
          auth.signedIn() ? profiles.refreshFollowing() : Promise.resolve(true),
          liveData.lives.refresh(),
          liveData.watchLives(),
          feedData.watchPosts(() => scope),
          auth.signedIn() ? presenceData.presence.start() : Promise.resolve(),
          followersView.loaded() ? followersView().then(view => view.refresh()) : Promise.resolve(),
        ].filter(Boolean);
        const results = await Promise.allSettled(tasks);
        const failed = results.some(result => result.status === 'rejected'
          || (result.status === 'fulfilled' && result.value === false))
          || activeFeed?.source.error || liveData.lives.error;
        if (failed) {
          reconnectAttempt++;
          retryReconnect = true;
        } else reconnectAttempt = 0;
      } catch (error) {
        console.warn('[sync] reconnect refresh could not start', error);
        reconnectAttempt++;
        retryReconnect = true;
      }
    })().finally(() => {
      reconnectInFlight = null;
      if (retryReconnect) scheduleConnectivityRefresh();
    });
  }, delay);
}
bus.on('online', () => {
  if (!$('netBanner').hidden) { $('netBanner').hidden = true; toast(t('backOnline')); }
  scheduleConnectivityRefresh();
});
if (!isOnline()) { $('netBanner').hidden = false; $('netBanner').textContent = t('offline'); }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (!isOnline()) {
    $('netBanner').hidden = false;
    $('netBanner').textContent = t('offline');
    scheduleConnectivityRefresh();
    return;
  }
  $('netBanner').hidden = true;
  scheduleConnectivityRefresh();
});
const syncingGoogleProfiles = new Set();
async function syncGoogleProfile() {
  if (!auth.googleAuthenticated) return;
  const user = auth.user;
  const userId = auth.userId;
  if (!user || !userId || syncingGoogleProfiles.has(userId)) return;
  syncingGoogleProfiles.add(userId);
  try {
    const sb = await supabase();
    const { data: existing, error: existingError } = await sb.from('mw_profiles')
      .select('username, avatar_url').eq('id', userId).maybeSingle();
    if (existingError) throw existingError;
    if (userId !== auth.userId || !auth.googleAuthenticated) return;
    const metadata = user.user_metadata || {};
    const identity = await registrationIdentity(sb, {
      email: user.email || '',
      requestedUsername: existing?.username || '',
      requestedDisplayName: authMetadataDisplayName(user),
      excludeId: userId,
    });
    const googleAvatar = [metadata.avatar_url, metadata.picture]
      .find(value => typeof value === 'string' && /^https:\/\//i.test(value));
    const avatarUrl = googleAvatar || existing?.avatar_url || '';
    const profileUpdate = {
      id: userId,
      display_name: identity.displayName,
      username: identity.username,
      avatar_url: avatarUrl,
    };
    if (identity.usernameAutoGenerated && identity.username !== existing?.username) {
      profileUpdate.username_auto_generated = true;
      profileUpdate.username_updated_at = null;
    }
    const { error } = await sb.from('mw_profiles').upsert(
      profileUpdate,
      { onConflict: 'id' },
    );
    if (error) throw error;
    profiles.update({ id: userId, name: identity.displayName, username: identity.username, avatar: avatarUrl });
  } catch (error) {
    console.error('[auth] Google profile could not be synchronized', error);
    toast(authErrorMessage(error));
  } finally {
    syncingGoogleProfiles.delete(userId);
    if (auth.googleAuthenticated && auth.userId !== userId) void syncGoogleProfile();
  }
}
bus.on('auth', () => {
  shell.toggleAttribute('data-signed-in', auth.signedIn());
  if (!auth.signedIn()) {
    const closeProfile = () => profileView.loaded()
      ? profileView().then(view => view.close()).catch(error => {
        console.error('[profile] Profile view could not close after sign-out', error);
      })
      : Promise.resolve();
    const closeMenu = novaMenu.loaded()
      ? novaMenu().then(menu => menu.sheet.close()).catch(error => {
        console.error('[auth] Nova menu could not close after sign-out', error);
      })
      : Promise.resolve();
    void closeMenu.then(closeProfile);
    showHome();
  }
  if (!auth.signedIn() && ['following', 'friends'].includes(scope)) scope = 'foryou';
  feedView.scope = null;
  setScope(scope);
  if (auth.signedIn()) {
    syncGoogleProfile();
    startSignedIn();
  }
});
shell.toggleAttribute('data-signed-in', auth.signedIn());
playback.onMute(muted => shell.toggleAttribute('data-muted', muted));
shell.toggleAttribute('data-muted', playback.muted);

// ---- Go -----------------------------------------------------------------------------------------------------
document.querySelectorAll('[data-i18n]').forEach(node => { node.textContent = t(node.dataset.i18n); });
applyTranslations();
$('friendsTab').setAttribute('aria-label', t('friends'));
$('profileSearch').setAttribute('aria-label', t('searchPeople'));
$('profileSearch').title = t('searchPeople');
document.addEventListener('mw:languagechange', () => {
  paintAmbientControls();
  const inboxButton = document.querySelector('[data-nav="inbox"]');
  if (inboxButton?.dataset.unread) {
    inboxButton.setAttribute('aria-label', `${t('inbox')}, ${inboxButton.dataset.unread} ${t('unreadMessages')}`);
  }
});
setScope(scope);
route();
const sharedPostId = new URLSearchParams(location.search).get('post');
if (sharedPostId) fetchSharedPost(sharedPostId).then(openPost).catch(error => toast(error?.message || t('imageUnavailable')));

// Signed-in extras, loaded when idle: incoming calls and online status.
let signedInStarted = false;
function startSignedIn() {
  if (signedInStarted || !auth.signedIn()) return;
  signedInStarted = true;
  callView().then(calls => calls.watch());
  import('./data/chats.js').then(({ inbox }) => {
    const button = document.querySelector('[data-nav="inbox"]');
    inbox.subscribe(rooms => {
      const count = (rooms || []).reduce((total, room) => total + Number(room.unreadCount || Number(room.unread)), 0);
      if (count) {
        button?.setAttribute('data-unread', count > 99 ? '99+' : String(count));
        button?.setAttribute('aria-label', `${t('inbox')}, ${count} ${t('unreadMessages')}`);
      } else {
        button?.removeAttribute('data-unread');
        button?.removeAttribute('aria-label');
      }
    });
    void inbox.load().catch(error => console.warn('[messages] unread badge could not be loaded', error));
  }).catch(error => console.warn('[messages] unread badge unavailable', error));
  import('./data/post-notifications.js').then(({ watchPostNotifications }) => watchPostNotifications())
    .catch(error => console.warn('[notifications] post realtime unavailable', error));
  import('./data/follow-notifications.js').then(({ watchFollowNotifications }) => watchFollowNotifications())
    .catch(error => console.warn('[notifications] follow realtime unavailable', error));
  import('./data/messages.js').then(({ onMessage }) => onMessage(({ type, message }) => {
    if (type === 'INSERT' && String(message?.receiver_id || '') === String(auth.userId || '')) {
      const sender = profiles.peek(message?.sender_id);
      toast(`${t('newMessage')}${sender?.name ? ` · ${sender.name}` : ''}`);
      import('./core/notification-sound.js').then(({ playMessageAlert }) => playMessageAlert())
        .catch(error => console.warn('[notifications] message tone could not be played', error));
    }
  })).catch(error => console.warn('[messages] realtime message alerts unavailable', error));
  import('./data/presence.js').then(({ presence }) => presence.start());
}

idle(() => {
  syncGoogleProfile();
  profiles.loadFollowing();
  startSignedIn();
  // LIVE badge: show when someone is live (cached list first, quiet refresh).
  import('./data/live.js').then(({ lives, watchLives }) => {
    lives.subscribe(list => {
      const count = Array.isArray(list) ? list.length : 0;
      const button = $('liveEntry');
      const badge = $('liveEntryBadge');
      button?.classList.toggle('has-live', count > 0);
      if (badge) {
        badge.hidden = count === 0;
        badge.textContent = count > 9 ? '9+' : String(count);
        badge.setAttribute('aria-label', count ? `${count} ${t('liveRoomsNow')}` : '');
      }
      button?.setAttribute('aria-label', count ? `${t('live')} · ${count} ${t('liveRoomsNow')}` : t('live'));
      button?.setAttribute('title', count ? `${count} ${t('liveRoomsNow')}` : t('live'));
    });
    watchLives().catch(error => console.warn('[live] realtime directory updates unavailable', error));
    lives.load().catch(error => console.warn('[live] directory list unavailable', error));
  });
  startUpdateCheck();
  initPushNotifications();
}, 2500);
