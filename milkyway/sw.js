// MilkyWay service worker.
// Precaches the new app shell (index.html + app/ modules) so startup never waits for the network; the feed itself
// comes from IndexedDB (app/core/store.js). Other assets are cached on first use by the shared stale-while-revalidate rule.
const CACHE='milkyway-v260-live-settings-video-publish';
const SHELL=['./','./index.html','./manifest.json','./favicon.ico','./icon-192.png','./icon-512.png','./brand/favicon-32.png','./splash.css?v=2','./splash.js?v=2','./brand/milkyway-splash.webp','./brand/milkyway-watermark-galaxy.webp',
  './app/app.css?v=39','./app/main.js','./app/config.js',
  './app/core/events.js','./app/core/sdk.js','./app/core/livekit-access.js','./app/core/net.js','./app/core/store.js','./app/core/sync.js','./app/core/device.js','./app/core/media.js','./app/core/media-files.js','./app/core/media-image.js','./app/core/media-worker.js','./app/core/media-optimizer.js','./app/core/post-download.js','./app/core/update-check.js','./app/core/i18n.js','./app/core/locales.js','./app/core/push.js','./app/core/notification-sound.js',
  './app/data/feed.js','./app/data/profiles.js','./app/data/comments.js','./app/data/live.js','./app/data/gifts.js','./app/data/chats.js','./app/data/messages.js','./app/data/groups.js','./app/data/chat-media.js','./app/data/presence.js','./app/data/promoted.js','./app/data/post-notifications.js',
  './app/ui/dom.js','./app/ui/pager.js','./app/ui/playback.js','./app/ui/feed-view.js','./app/ui/sheet.js','./app/ui/live-view.js','./app/ui/live-session.js','./app/ui/live-controls.js','./app/ui/voice-effects.js',
  './app/ui/comments-sheet.js','./app/ui/gift-tray.js','./app/ui/inbox-view.js','./app/ui/group-view.js','./app/ui/chat-composer.js','./app/ui/walkie-talkie.js','./app/ui/watch-party.js','./app/ui/auth-sheet.js','./app/ui/password-sheet.js','./app/ui/profile-view.js','./app/ui/profile-crop-math.js','./app/ui/profile-search.js','./app/ui/discovery-view.js','./app/ui/post-viewer.js','./app/ui/compose-sheet.js','./app/ui/call-view.js','./app/ui/settings-view.js','./app/ui/studio-view.js','./app/ui/admin-view.js','./app/ui/wallet-onboarding.js','./app/ui/share-sheet.js',
  'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2'];
// The test harness loads this file without importScripts, so caching is skipped there.
if (typeof importScripts === 'function') importScripts('/sw-cache.js');
if (self.MWCache) self.MWCache.install({
  prefix: 'milkyway-',
  version: CACHE.replace(/^milkyway-/, ''),
  directMedia: true,
  skipWaiting: true,
  legacy: [key => ['milkyway-images', 'mw-media-v1', 'mw-feed-videos', 'mw-offline-videos', 'Offline videos'].includes(key)],
  precache: SHELL,
  required: ['./', './index.html', './app/app.css?v=39', './app/main.js', './app/ui/inbox-view.js', './app/ui/watch-party.js', './app/core/store.js', './app/ui/feed-view.js', './app/ui/discovery-view.js'],
  offlinePage: './index.html',
});
const CALL_HASH=/^#call=([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i;
const POST_ID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
function showCall(data){
  const call=data.call||{};
  const address=new URL(data.url,self.location.origin),match=CALL_HASH.exec(address.hash);
  if(!match||match[1].toLowerCase()!==String(call.id||'').toLowerCase()||!['ring','missed'].includes(call.kind))return Promise.resolve();
  return self.clients.matchAll({type:'window',includeUncontrolled:true}).then(clients=>{
    const visible=clients.filter(client=>client.visibilityState==='visible'&&new URL(client.url).pathname.startsWith('/milkyway/'));
    // An open app rings by itself; the push only nudges it to check straight away.
    if(call.kind==='ring'&&visible.length){visible.forEach(client=>client.postMessage({type:'mw-call-push',id:call.id,mode:call.mode,callType:call.callType,videoEnabled:call.videoEnabled,isVideo:call.isVideo}));return}
    const ring=call.kind==='ring';
    return self.registration.showNotification(data.title.slice(0,160),{body:data.body.slice(0,200),icon:'./icon-192.png',badge:'./brand/milkyway-emblem-96.png',tag:String(data.tag||'').slice(0,180),renotify:true,requireInteraction:ring,silent:false,vibrate:ring?[700,350,700,350,700,350,700,350,700]:[200],timestamp:Date.now(),
      actions:ring?[{action:'answer',title:String(call.answer||'Answer').slice(0,40)},{action:'decline',title:String(call.decline||'Decline').slice(0,40)}]:[],
      data:{url:address.href,call:{id:call.id,kind:call.kind,mode:call.mode,callType:call.callType,videoEnabled:call.videoEnabled,isVideo:call.isVideo}}});
  });
}
self.addEventListener('push', event => {
  let data;
  try { data = event.data?.json(); } catch { return; }
  if (!data || typeof data.title !== 'string' || typeof data.body !== 'string' || typeof data.url !== 'string') return;
  let address;
  try { address = new URL(data.url, self.location.origin); } catch { return; }
  if (address.origin !== self.location.origin || address.pathname !== '/milkyway/') return;
  if (data.call) { event.waitUntil(showCall(data)); return; }
  if (data.post && POST_ID.test(data.post.id || '')
    && address.searchParams.get('post') === data.post.id) {
    event.waitUntil(self.registration.showNotification(data.title.slice(0, 160), {
      body: data.body.slice(0, 200),
      icon: './icon-192.png',
      badge: './brand/milkyway-emblem-96.png',
      tag: String(data.tag || `post:${data.post.id}`).slice(0, 180),
      renotify: false,
      data: { url: address.href },
    }));
    return;
  }
  if (/^#live=mw-conversation-(audio|video)-[a-f0-9-]{36}$/i.test(address.hash)) {
    event.waitUntil(self.registration.showNotification(data.title.slice(0, 160), {
      body: data.body.slice(0, 200),
      icon: './icon-192.png',
      badge: './brand/milkyway-emblem-96.png',
      tag: String(data.tag || '').slice(0, 180),
      renotify: false,
      silent: data.silent === true,
      data: { url: address.href },
    }));
    return;
  }
  event.waitUntil(self.registration.showNotification(data.title.slice(0, 160), {
    body: data.body.slice(0, 200),
    icon: './icon-192.png',
    badge: './brand/milkyway-emblem-96.png',
    tag: String(data.tag || '').slice(0, 180),
    renotify: false,
    silent: data.silent === true,
    data: { url: address.href },
  }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  let address;
  try { address = new URL(event.notification.data?.url || '/milkyway/', self.location.origin); }
  catch { return; }
  if (address.origin !== self.location.origin || address.pathname !== '/milkyway/') return;
  const call = event.notification.data?.call;
  if (call && CALL_HASH.test(address.hash)) {
    // Ringing: Answer / Decline / tap; missed: open the chats. "return" brings back an ongoing call.
    const action = call.kind === 'ring' ? (['answer', 'decline'].includes(event.action) ? event.action : 'open') : call.kind === 'active' ? 'return' : 'missed';
    event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async clients => {
      const client = clients.find(item => new URL(item.url).pathname.startsWith('/milkyway/'));
      if (client) { client.postMessage({ type: 'mw-call-action', id: call.id, action, mode: call.mode, callType: call.callType, videoEnabled: call.videoEnabled, isVideo: call.isVideo });await client.focus?.().catch(() => {}); }
      else {
        address.searchParams.set('do', action);
        await self.clients.openWindow(address.href);
      }
    }));
    return;
  }
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async clients => {
    const client = clients.find(item => new URL(item.url).pathname.startsWith('/milkyway/'));
    if (client) { client.postMessage({ type: 'mw-notification-click', url: address.href });await client.focus?.(); }
    else await self.clients.openWindow(address.href);
  }));
});

self.addEventListener('fetch', event => {
  const url = event.request.url;
  if (event.request.method !== 'GET') return;
  let address;try{address=new URL(url)}catch{return}
  if(address.origin!==self.location.origin)return;
  // Locale catalogs are fetched only when needed and cached after first use for offline language support.
  if (/\/milkyway\/locales\/(?:ar|pt|hi|de)(?:-extra)?\.js(?:\?|$)/i.test(url)) {
    event.respondWith((async () => {
      const cache = await caches.open('mw-locale-catalogs-v1');
      try {
        const response = await fetch(event.request);
        if (response.ok) await cache.put(event.request, response.clone());
        return response;
      } catch (error) {
        const saved = await cache.match(event.request);
        if (saved) return saved;
        throw error;
      }
    })());
    return;
  }
});
