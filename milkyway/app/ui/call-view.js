// One-to-one audio and video calls (LiveKit media, MilkyWay call records via /api/milkyway-call).
//
//   calls.start(peer, 'video')  → rings the other person and opens the call screen
//   calls.watch()               → listens for incoming calls (Realtime nudge + polling fallback)
//
// The caller connects to the LiveKit room while it rings, so audio/video flows the moment the other side accepts.
import { config } from '../config.js';
import { api, auth, supabase } from '../core/net.js';
import { bus } from '../core/events.js';
import { loadLiveKit } from '../core/sdk.js';
import { assertRoomAccess } from '../core/livekit-access.js';
import { t } from '../core/i18n.js';
import { profiles } from '../data/profiles.js';
import { h, icon, avatar, toast } from './dom.js';
import { playback } from './playback.js';

const CALL_API = `${config.api.base}/milkyway-call`;

const callErrorText = error => [error, error?.cause, error?.reason, ...(Array.isArray(error?.errors) ? error.errors : [])]
  .flatMap(item => [item?.message, item?.reason, item?.code])
  .filter(value => value != null).join(' ');
const callErrorCode = error => {
  const code = error?.code ?? error?.cause?.code ?? error?.status ?? error?.cause?.status;
  if (code != null) return code;
  return /insufficient permissions\D*(\d+)/i.exec(callErrorText(error))?.[1] || 'unknown';
};
const isUsageLimitError = error => [402, 429].includes(error?.status)
  || /quota|resource[\s_-]*exhausted|rate.?limit|usage limit|limit reached|too many requests/i.test(callErrorText(error));
const CALL_TOKEN_ENDPOINT = `${config.api.base}/milkyway-call?action=token`;
async function callAccessToken(roomName, callId, name, callType) {
  const access = await callApi('token', { id: callId, name, callType });
  if (access?.identity && access.identity !== auth.userId) throw new Error('The LiveKit token belongs to a different participant.');
  return assertRoomAccess(access, roomName, '', auth.userId, callType);
}
const RING_MS = 55_000;
const callApi = (action, body) => api(action === 'token' ? CALL_TOKEN_ENDPOINT : `${CALL_API}?action=${action}`, body ? {
  method: 'POST', body, timeout: 15000, ...(action === 'token' ? { cache: 'no-store' } : {}),
} : { timeout: 12000 });
const getCall = id => api(`${CALL_API}?id=${encodeURIComponent(id)}`, { timeout: 10000 }).then(data => data?.call || null);
const callTypeOf = call => call?.offer?.callType === 'video' || call?.offer?.mode === 'video' || call?.offer?.videoEnabled === true || call?.offer?.isVideo === true
  || call?.callType === 'video' || call?.mode === 'video' || call?.videoEnabled === true || call?.isVideo === true ? 'video' : 'audio';
const videoHint = hint => hint?.callType === 'video' || hint?.mode === 'video'
  || [true, 'true'].includes(hint?.videoEnabled) || [true, 'true'].includes(hint?.isVideo);

const icons = {
  phone: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25 11.4 11.4 0 0 0 3.6.57 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.45.57 3.57a1 1 0 0 1-.25 1L6.6 10.8z"/></svg>',
  hangup: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 9c-1.6 0-3.15.25-4.6.72v3.1c0 .4-.23.74-.56.9-.98.49-1.87 1.12-2.66 1.85a1 1 0 0 1-1.41-.02L.29 13.08a1 1 0 0 1 0-1.41A16.9 16.9 0 0 1 12 7c4.5 0 8.6 1.76 11.7 4.67a1 1 0 0 1 0 1.41l-2.48 2.47a1 1 0 0 1-1.41.02 11.3 11.3 0 0 0-2.67-1.85 1 1 0 0 1-.56-.9v-3.1C15.15 9.25 13.6 9 12 9z"/></svg>',
  micOff: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 11h-1.7c0 .74-.16 1.43-.43 2.05l1.23 1.23A6.9 6.9 0 0 0 19 11zm-4.02.17V5a3 3 0 0 0-5.96-.59l5.96 5.96v.8zM4.27 3 3 4.27l6.01 6.01V11a3 3 0 0 0 4.29 2.71l1.66 1.66A5 5 0 0 1 7 11H5.3a6.9 6.9 0 0 0 5.7 6.72V21h2v-3.28c.9-.13 1.75-.44 2.5-.88L19.73 21 21 19.73 4.27 3z"/></svg>',
  camOff: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 6.5l-4 4V7a1 1 0 0 0-1-1H9.82L21 17.18V6.5zM3.27 2 2 3.27 4.73 6H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h12c.21 0 .39-.08.55-.18L19.73 21 21 19.73 3.27 2z"/></svg>',
};

class CallScreen {
  constructor({ call, peer, callType, mode, incoming }) {
    this.call = call;
    this.peer = peer;
    this.callType = callType || (mode === 'video' || callTypeOf(call) === 'video' ? 'video' : 'audio');
    this.mode = this.callType;
    this.incoming = incoming;
    this.closed = false;
    this.connecting = false;
    this.roomConnected = false;
    this.connectedAt = 0;
    this.micOn = true;
    this.camOn = this.callType === 'video';
    this.speakerOn = false;
    this.speakerDeviceId = '';
    this.facing = 'user';
    this.minimized = false;
    this.#build();
    playback.suspend(true);
    if (incoming) {
      this.#setState('incoming');
      this.#startRingtone();
      this.ringTimer = setTimeout(() => this.hangUp('missed'), RING_MS);
    }
    else { this.#setState('ringing'); this.#connect(); this.ringTimer = setTimeout(() => this.hangUp('missed'), RING_MS); }
    this.poll = setInterval(() => this.#check(), 5000);
    if (incoming) navigator.vibrate?.([400, 200, 400, 200, 400]);
  }

  #startRingtone() {
    const AudioContext = window.AudioContext || window.webkitAudioContext;
    if (!AudioContext) return;
    try {
      const context = this.ringtoneContext = new AudioContext();
      const oscillator = this.ringtoneOscillator = context.createOscillator();
      const gain = this.ringtoneGain = context.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.value = 440;
      gain.gain.value = 0.0001;
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start();
      const ring = () => {
        const now = context.currentTime;
        gain.gain.cancelScheduledValues(now);
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.exponentialRampToValueAtTime(0.14, now + 0.03);
        gain.gain.setValueAtTime(0.14, now + 0.22);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.27);
        gain.gain.setValueAtTime(0.0001, now + 0.38);
        gain.gain.exponentialRampToValueAtTime(0.14, now + 0.41);
        gain.gain.setValueAtTime(0.14, now + 0.6);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.65);
      };
      ring();
      this.ringtoneTimer = setInterval(ring, 1600);
      if (context.state === 'suspended') context.resume().catch(error => console.warn('[call] ringtone playback blocked', error));
    } catch (error) {
      console.warn('[call] ringtone unavailable', error);
      this.#stopRingtone();
    }
  }

  #stopRingtone() {
    clearInterval(this.ringtoneTimer);
    this.ringtoneTimer = null;
    try { this.ringtoneOscillator?.stop(); } catch {}
    this.ringtoneOscillator = null;
    const context = this.ringtoneContext;
    this.ringtoneContext = null;
    this.ringtoneGain = null;
    if (context && context.state !== 'closed') context.close().catch(error => console.warn('[call] ringtone cleanup failed', error));
  }

  #build() {
    const person = profiles.peek(this.peer) || { id: this.peer, name: 'MilkyWay' };
    this.remote = h('div', { class: 'call-remote' });
    this.local = h('div', { class: 'call-local' });
    this.status = h('span', { class: 'call-status', role: 'status', 'aria-live': 'polite' });
    this.errorMessage = h('p', { class: 'call-error', role: 'alert', hidden: true });
    this.playAudioBtn = h('button', {
      class: 'pill-btn call-audio-playback', type: 'button', hidden: true, onclick: () => this.#enableRemoteAudio(),
    }, t('tapForSound'));
    this.retryBtn = h('button', {
      class: 'pill-btn call-retry', type: 'button', hidden: true, onclick: () => this.#connect(),
    }, t('retry'));
    this.audioBox = h('div', { hidden: true });
    const button = (label, html, onclick, extra = '') => h('button', { class: `call-btn ${extra}`, type: 'button', 'aria-label': label, title: label, html, onclick });
    this.micBtn = button(t('callMuteMic'), icon.mic, () => this.#toggleMic());
    this.camBtn = button(t('callTurnCameraOff'), icon.camera, () => this.#toggleCam());
    this.flipBtn = button(t('flipCamera'), icon.flip, () => this.#flip());
    this.speakerBtn = button(t('callSpeakerOn'), icon.sound, () => this.#toggleSpeaker());
    this.minimizeBtn = h('button', {
      class: 'call-minimize', type: 'button', 'aria-label': t('minimizeCall'), title: t('minimizeCall'),
      onclick: () => this.minimize(),
    }, '−');
    this.endBtn = button(t('endCall'), icons.hangup, () => this.hangUp(this.connectedAt ? 'ended' : 'cancelled'), 'end');
    if (this.mode !== 'video') { this.camBtn.hidden = true; this.flipBtn.hidden = true; }
    this.controls = h('div', { class: 'call-controls', role: 'group', 'aria-label': t('callControls') },
      this.micBtn, this.camBtn, this.flipBtn, this.speakerBtn, this.endBtn);
    this.acceptVideoBtn = h('button', {
      class: 'call-answer-option call-answer-video', type: 'button', 'aria-label': t('callAcceptVideo'),
      onclick: () => this.#accept(true),
    }, h('span', { class: 'call-answer-icon', html: icon.camera }), h('span', {}, t('callAcceptVideo')));
    this.acceptAudioBtn = h('button', {
      class: 'call-answer-option call-answer-audio', type: 'button',
      'aria-label': this.mode === 'video' ? t('callAcceptAudioOnly') : t('callAcceptAudio'),
      onclick: () => this.#accept(false),
    }, h('span', { class: 'call-answer-icon', html: icons.phone }),
    h('span', {}, this.mode === 'video' ? t('callAcceptAudioOnly') : t('callAcceptAudio')));
    this.declineBtn = h('button', {
      class: 'call-answer-decline', type: 'button', 'aria-label': t('callDecline'),
      onclick: () => this.#decline(),
    }, h('span', { class: 'call-answer-icon', html: icons.hangup }), t('decline'));
    if (this.mode !== 'video') this.acceptVideoBtn.hidden = true;
    this.answer = h('div', { class: 'call-answer', role: 'group', 'aria-label': this.mode === 'video' ? t('incomingVideo') : t('incomingAudio') },
      h('div', { class: 'call-answer-choices' }, this.acceptVideoBtn, this.acceptAudioBtn), this.declineBtn);
    this.videoBadge = h('span', { class: 'call-video-badge', hidden: this.mode !== 'video' },
      h('span', { class: 'call-video-badge-icon', html: icon.camera }), t('videoCall'));
    this.#syncControls();
    this.root = h('div', { class: 'call-layer', role: 'dialog', 'aria-modal': 'true', 'aria-label': this.mode === 'video' ? t('videoCall') : t('audioCall'), 'data-mode': this.mode },
      this.remote, this.local,
      h('div', { class: 'call-info' }, avatar(person, 104), h('b', { class: 'call-name' }, person.name), this.videoBadge, this.status, this.playAudioBtn, this.errorMessage, this.retryBtn),
      this.controls, this.answer, this.audioBox, this.minimizeBtn);
    this.returnBar = h('div', {
      class: 'active-session-bar call-return-bar', hidden: true, role: 'region', 'aria-label': t('activeCall'),
    },
    h('span', { class: 'active-session-label' }, `${t('activeCall')} · ${this.mode === 'video' ? t('videoCall') : t('audioCall')}`),
    h('button', { type: 'button', onclick: () => this.restore() }, t('returnToCall')),
    h('button', {
      class: 'active-session-end', type: 'button',
      onclick: () => this.hangUp(this.connectedAt ? 'ended' : 'cancelled'),
    }, t('endCall')));
    document.body.append(this.root);
    document.body.append(this.returnBar);
    requestAnimationFrame(() => this.root.classList.add('open'));
    if (!profiles.peek(this.peer)) profiles.many([this.peer]).then(map => {
      const found = map.get(this.peer);
      if (found && !this.closed) { this.root.querySelector('.call-name').textContent = found.name; this.root.querySelector('.call-info .avatar').replaceWith(avatar(found, 104)); }
    });
  }

  #setState(state) {
    this.state = state;
    this.root.dataset.state = state;
    const labels = {
      incoming: this.mode === 'video' ? t('incomingVideo') : t('incomingAudio'),
      ringing: t('ringing'), connecting: t('joining'), connected: t('callConnected'),
      reconnecting: t('reconnecting'), ended: t('callEnded'), declined: t('callDeclined'), missed: t('noAnswer'), failed: t('callFailed'),
    };
    this.status.textContent = labels[state] || '';
    clearInterval(this.clock);
    if (state === 'connected') {
      this.connectedAt ||= Date.now();
      const tick = () => {
        const s = Math.floor((Date.now() - this.connectedAt) / 1000);
        this.status.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
      };
      tick();
      this.clock = setInterval(tick, 1000);
    }
  }

  async #connect() {
    if (this.closed || this.connecting) return;
    this.connecting = true;
    this.retryBtn.hidden = true;
    this.errorMessage.hidden = true;
    this.#setState('connecting');
    try {
      const roomName = `dm-call-${[this.call.caller_id, this.call.callee_id].map(id => id.toLowerCase()).sort().join('-')}`;
      this.roomName = roomName;
      const [sdk, access] = await Promise.all([loadLiveKit(), callAccessToken(roomName, this.call.id, auth.name, this.callType)]);
      if (this.closed) return;
      assertRoomAccess(access, roomName, '', auth.userId, this.callType);
      const { Room, RoomEvent, Track } = sdk;
      // LiveKit negotiates ICE/TURN with its SFU; the SDK manages mobile network reconnection.
      const room = this.room = new Room({
        adaptiveStream: true, dynacast: true,
        videoCaptureDefaults: { resolution: { width: 960, height: 540, frameRate: 24 }, facingMode: 'user' },
        audioCaptureDefaults: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      room
        .on(RoomEvent.TrackSubscribed, track => this.#attachRemote(track, Track))
        .on(RoomEvent.TrackUnsubscribed, track => {
          track.detach().forEach(element => element.remove());
          if (track.kind === 'video' && !this.remote.querySelector('video')) this.root.classList.remove('has-video');
        })
        .on(RoomEvent.ParticipantConnected, () => this.#peerJoined())
        .on(RoomEvent.ParticipantDisconnected, () => { if (this.connectedAt && !room.remoteParticipants.size) this.hangUp('ended'); })
        .on(RoomEvent.Reconnecting, () => this.#setState('reconnecting'))
        .on(RoomEvent.Reconnected, () => this.#setState(room.remoteParticipants.size ? 'connected' : 'ringing'))
        .on(RoomEvent.Disconnected, reason => {
          if (this.closed || !this.roomConnected) return;
          if ([sdk.DisconnectReason?.ROOM_DELETED, sdk.DisconnectReason?.PARTICIPANT_REMOVED].includes(reason)) {
            this.finish('ended');
            return;
          }
          this.#showConnectionError(new Error(`LiveKit disconnected${reason ? `: ${reason}` : '.'}`));
        })
        .on(RoomEvent.LocalTrackPublished, publication => {
          if (publication.track?.kind === 'video') this.#attachLocalVideo(publication.track);
        });
      await room.connect(access.serverUrl, access.token, { autoSubscribe: true });
      this.roomConnected = true;
      if (this.closed) { this.#disconnectRoom(); return; }
      try { await room.localParticipant.setMicrophoneEnabled(this.micOn); }
      catch (error) {
        console.warn('[call] microphone setup failed', error);
        toast(error?.message || t('micNeeded'));
      }
      if (this.camOn && this.callType === 'video') {
        if (await this.#cameraPermissionDenied()) {
          this.camOn = false;
          this.#syncControls();
          this.local.hidden = true;
          this.#showMediaError({ name: 'NotAllowedError' }, 'camera publishing');
        } else {
          try {
            this.camOn = true;
            await room.localParticipant.setCameraEnabled(true, { facingMode: this.facing });
          } catch (error) {
            this.camOn = false;
            this.#syncControls();
            this.#showMediaError(error, 'camera publishing');
          }
        }
      }
      if (room.remoteParticipants.size) this.#peerJoined();
      room.remoteParticipants.forEach(participant => participant.trackPublications.forEach(publication => publication.track && this.#attachRemote(publication.track, Track)));
    } catch (error) {
      if (this.closed) return;
      console.warn('[call] connect failed', error);
      this.#showConnectionError(error);
    } finally {
      this.connecting = false;
    }
  }

  #showConnectionError(error) {
    if (this.closed) return;
    const raw = callErrorText(error);
    const limited = isUsageLimitError(error);
    if (limited) console.warn('[call] LiveKit usage limit reached', {
      status: error?.status || null, code: error?.code || null, message: raw,
    });
    const serviceFailure = error?.status >= 500 || error?.name === 'TimeoutError'
      || /signal|api key|websocket|token|livekit|service unavailable|unreachable|network|failed to fetch|load failed|timeout|timed? ?out|aborted/i.test(raw);
    const message = limited ? t('callServiceLimited')
      : serviceFailure ? `${t('callServiceError')}${raw ? ` ${raw}` : ''}`
        : raw ? `${t('callFailed')}: ${raw}` : t('callFailed');
    this.#setState('failed');
    this.errorMessage.textContent = message;
    this.errorMessage.hidden = false;
    this.retryBtn.hidden = false;
    toast(message);
    this.#disconnectRoom();
  }

  #showMediaError(error, operation) {
    const detail = callErrorText(error) || t('callFailed');
    const diagnostics = {
      endpoint: CALL_TOKEN_ENDPOINT,
      participantIdentity: auth.userId || 'unknown',
      roomName: this.roomName || 'unknown',
      errorCode: callErrorCode(error),
    };
    console.error(`[call] ${operation} failed`, diagnostics, error);
    const nestedErrors = [error, error?.cause, error?.reason, ...(Array.isArray(error?.errors) ? error.errors : [])];
    const permissionDenied = nestedErrors.some(item => ['NotAllowedError', 'PermissionDeniedError', 'SecurityError'].includes(item?.name)
      || /camera permission (?:was )?denied|not allowed to access (?:the )?camera/i.test(String(item?.message || '')));
    const publishDenied = operation === 'camera publishing'
      && (String(diagnostics.errorCode) === '15' || /insufficient permissions/i.test(detail));
    const message = permissionDenied ? t('callCameraPermissionDenied')
      : publishDenied ? t('callCameraPublishDenied')
        : error?.name === 'NotFoundError' ? t('callCameraUnavailable')
          : `${operation === 'camera publishing' ? t('cameraPublishFailed') : t('cameraActionFailed')}: ${detail}`;
    this.errorMessage.textContent = message;
    this.errorMessage.hidden = false;
    toast(message);
  }

  async #cameraPermissionDenied() {
    if (!navigator.permissions?.query) return false;
    try {
      const permission = await navigator.permissions.query({ name: 'camera' });
      return permission.state === 'denied';
    } catch (error) {
      if (error?.name !== 'TypeError') console.warn('[call] camera permission state could not be checked', error);
      return false;
    }
  }

  #disconnectRoom() {
    const room = this.room;
    this.room = null;
    this.roomConnected = false;
    if (this.previousAudioSessionType && navigator.audioSession) {
      try { navigator.audioSession.type = this.previousAudioSessionType; }
      catch (error) { console.warn('[call] audio session restore failed', error); }
      this.previousAudioSessionType = '';
      this.speakerOn = false;
      this.#syncControls();
    }
    if (room) {
      try { room.removeAllListeners?.(); }
      catch (error) { console.warn('[call] listener cleanup failed', error); }
      try {
        for (const participant of [room.localParticipant, ...room.remoteParticipants.values()]) {
          for (const publication of participant.trackPublications.values()) {
            publication.track?.detach().forEach(element => element.remove());
          }
        }
      } catch (error) { console.warn('[call] track cleanup failed', error); }
      try { Promise.resolve(room.disconnect()).catch(error => console.warn('[call] LiveKit disconnect failed', error)); }
      catch (error) { console.warn('[call] LiveKit disconnect failed', error); }
    }
    this.audioBox.replaceChildren();
    this.playAudioBtn.hidden = true;
    this.remote.replaceChildren();
    this.local.replaceChildren();
    this.root.classList.remove('has-video');
  }

  #peerJoined() {
    clearTimeout(this.ringTimer);
    if (this.state !== 'connected') this.#setState('connected');
  }

  #attachLocalVideo(track) {
    const element = document.createElement('video');
    element.autoplay = true;
    element.playsInline = true;
    element.muted = true;
    element.style.transform = this.facing === 'user' ? 'scaleX(-1)' : '';
    track.attach(element);
    this.local.replaceChildren(element);
    this.local.hidden = false;
  }

  #attachRemote(track, Track) {
    if (track.kind === Track.Kind.Audio) {
      const element = track.attach();
      this.audioBox.append(element);
      if (this.speakerOn && this.speakerDeviceId && typeof element.setSinkId === 'function') {
        element.setSinkId(this.speakerDeviceId).catch(error => console.warn('[call] audio output could not be updated', error));
      }
      element.play().then(() => { if (!this.closed) this.playAudioBtn.hidden = true; })
        .catch(() => { if (!this.closed) this.playAudioBtn.hidden = false; });
      return;
    }
    const element = document.createElement('video');
    element.autoplay = true;
    element.playsInline = true;
    track.attach(element);
    this.remote.replaceChildren(element);
    this.root.classList.add('has-video');
  }

  async #enableRemoteAudio() {
    try {
      await Promise.all([...this.audioBox.querySelectorAll('audio')].map(element => element.play()));
      this.playAudioBtn.hidden = true;
    } catch (error) { toast(error?.message || t('callFailed')); }
  }

  async #accept(enableVideo = this.callType === 'video') {
    if (this.closed || this.state !== 'incoming') return;
    this.camOn = this.callType === 'video' && enableVideo;
    this.#syncControls();
    navigator.vibrate?.(0);
    clearTimeout(this.ringTimer);
    this.#stopRingtone();
    this.#setState('connecting');
    try {
      const result = await callApi('accept', { id: this.call.id });
      this.call = result?.call || this.call;
      this.incoming = false;
      this.#connect();
    } catch (error) { toast(error?.message || t('callFailed')); this.finish('ended'); }
  }

  acceptFromNotification() { return this.#accept(); }

  async #decline() {
    navigator.vibrate?.(0);
    this.#stopRingtone();
    callApi('decline', { id: this.call.id }).catch(() => {});
    this.finish('declined');
  }

  async #check() {
    if (this.closed || document.visibilityState === 'hidden') return;
    try {
      const call = await getCall(this.call.id);
      if (!call || this.closed) return;
      this.call = call;
      if (call.status === 'declined') this.finish('declined');
      else if (call.status === 'ended') this.finish(call.answer?.outcome === 'missed' ? 'missed' : 'ended');
    } catch {}
  }

  /** Nudges from the other side (Realtime), so state changes show at once. */
  nudge(kind) {
    if (kind === 'declined') this.finish('declined');
    else if (kind === 'ended') this.finish('ended');
    else this.#check();
  }

  async #toggleMic() {
    const enabled = !this.micOn;
    try { await this.room?.localParticipant.setMicrophoneEnabled(enabled); }
    catch (error) { toast(error?.message || t('callFailed')); return; }
    this.micOn = enabled;
    this.#syncControls();
  }

  async #toggleCam() {
    const enabled = !this.camOn;
    if (!this.room) return;
    if (enabled && await this.#cameraPermissionDenied()) {
      this.#showMediaError({ name: 'NotAllowedError' }, 'camera toggle');
      return;
    }
    try { await this.room.localParticipant.setCameraEnabled(enabled, { facingMode: this.facing }); }
    catch (error) { this.#showMediaError(error, 'camera toggle'); return; }
    this.camOn = enabled;
    this.#syncControls();
    this.local.hidden = !this.camOn;
    if (enabled) this.errorMessage.hidden = true;
  }

  #syncControls() {
    this.micBtn?.classList.toggle('off', !this.micOn);
    this.micBtn?.setAttribute('aria-label', t(this.micOn ? 'callMuteMic' : 'callUnmuteMic'));
    this.micBtn?.setAttribute('title', t(this.micOn ? 'callMuteMic' : 'callUnmuteMic'));
    this.micBtn?.setAttribute('aria-pressed', String(this.micOn));
    if (this.micBtn) this.micBtn.innerHTML = this.micOn ? icon.mic : icons.micOff;
    this.camBtn?.classList.toggle('off', !this.camOn);
    this.camBtn?.setAttribute('aria-label', t(this.camOn ? 'callTurnCameraOff' : 'callTurnCameraOn'));
    this.camBtn?.setAttribute('title', t(this.camOn ? 'callTurnCameraOff' : 'callTurnCameraOn'));
    this.camBtn?.setAttribute('aria-pressed', String(this.camOn));
    if (this.camBtn) this.camBtn.innerHTML = this.camOn ? icon.camera : icons.camOff;
    this.speakerBtn?.classList.toggle('on', this.speakerOn);
    this.speakerBtn?.setAttribute('aria-label', t(this.speakerOn ? 'callSpeakerOff' : 'callSpeakerOn'));
    this.speakerBtn?.setAttribute('title', t(this.speakerOn ? 'callSpeakerOff' : 'callSpeakerOn'));
    this.speakerBtn?.setAttribute('aria-pressed', String(this.speakerOn));
  }

  async #toggleSpeaker() {
    const enabled = !this.speakerOn;
    this.speakerBtn.disabled = true;
    try {
      const audioSession = navigator.audioSession;
      if (audioSession && 'type' in audioSession) {
        if (enabled) {
          this.previousAudioSessionType = audioSession.type || 'auto';
          audioSession.type = 'playback';
        } else {
          audioSession.type = this.previousAudioSessionType || 'auto';
          this.previousAudioSessionType = '';
        }
      } else {
        const mediaDevices = navigator.mediaDevices;
        const audio = [...this.audioBox.querySelectorAll('audio')];
        if (typeof document.createElement('audio').setSinkId !== 'function') throw new Error(t('callAudioOutputUnavailable'));
        if (enabled) {
          const devices = await mediaDevices.enumerateDevices();
          let output = devices.find(device => device.kind === 'audiooutput' && /speaker|loudspeaker/i.test(device.label));
          if (!output && mediaDevices.selectAudioOutput) output = await mediaDevices.selectAudioOutput();
          if (!output?.deviceId) throw new Error(t('callAudioOutputUnavailable'));
          this.speakerDeviceId = output.deviceId;
          await Promise.all(audio.map(element => element.setSinkId(this.speakerDeviceId)));
        } else {
          await Promise.all(audio.map(element => element.setSinkId('')));
          this.speakerDeviceId = '';
        }
      }
      this.speakerOn = enabled;
      this.#syncControls();
    } catch (error) {
      toast(error?.message || t('callAudioOutputUnavailable'));
    } finally {
      this.speakerBtn.disabled = false;
    }
  }

  async #flip() {
    const facing = this.facing === 'user' ? 'environment' : 'user';
    const publication = [...(this.room?.localParticipant.videoTrackPublications?.values() || [])][0];
    if (!publication?.track) return;
    try {
      await publication.track.restartTrack({ facingMode: facing });
      this.facing = facing;
      const localVideo = this.local.querySelector('video');
      if (localVideo) localVideo.style.transform = facing === 'user' ? 'scaleX(-1)' : '';
    } catch (error) { toast(error?.message || t('callFailed')); }
  }

  hangUp(outcome = 'ended') {
    if (this.closed) return;
    callApi('end', { id: this.call.id, outcome }).catch(() => {});
    this.finish(outcome === 'missed' ? 'missed' : 'ended');
  }

  minimize() {
    if (this.closed) return;
    this.minimized = true;
    this.root.hidden = true;
    this.returnBar.hidden = false;
  }

  restore() {
    if (this.closed) return;
    this.minimized = false;
    this.root.hidden = false;
    this.returnBar.hidden = true;
  }

  onAppResume() {
    if (this.closed) return;
    if (this.minimized) this.returnBar.hidden = false;
    const audioResume = this.room?.startAudio?.();
    audioResume?.catch?.(error => console.warn('[call] audio playback could not resume', error));
    this.#check();
  }

  finish(state = 'ended') {
    if (this.closed) return;
    this.closed = true;
    navigator.vibrate?.(0);
    clearTimeout(this.ringTimer); clearInterval(this.poll); clearInterval(this.clock);
    this.#stopRingtone();
    this.#disconnectRoom();
    this.#setState(state);
    this.root.classList.add('closing');
    setTimeout(() => { this.root.remove(); playback.suspend(false); }, 1400);
    this.returnBar.remove();
    calls.active = calls.active === this ? null : calls.active;
  }
}

export const calls = {
  active: null,

  /** Rings `peer` (user id) with an audio or video call. */
  async start(peer, mode = 'audio') {
    if (!auth.signedIn() || !peer) return;
    if (calls.active) { toast(t('calling')); return; }
    if (!navigator.mediaDevices?.getUserMedia) { toast(t('micNeeded')); return; }
    try {
      const callType = mode === 'video' ? 'video' : 'audio';
      const videoEnabled = callType === 'video';
      const result = await callApi('start', { callee: peer, mode: callType, callType, videoEnabled, isVideo: videoEnabled, name: auth.name });
      if (!result?.call) throw new Error(t('callFailed'));
      const resolvedCallType = result.callType === 'video' || result.videoEnabled === true || result.isVideo === true || callTypeOf(result.call) === 'video'
        ? 'video' : callType;
      calls.active = new CallScreen({ call: result.call, peer, callType: resolvedCallType, incoming: false });
    } catch (error) { toast(error?.message || t('callFailed')); }
  },

  /** Opens a ringing call addressed to me (from a notification link, the Realtime nudge or polling). */
  async ring(callOrId, hint = null) {
    if (!auth.signedIn() || calls.active) return;
    try {
      const signal = hint || (typeof callOrId === 'object' ? callOrId : null);
      const callId = typeof callOrId === 'string' ? callOrId : callOrId?.id;
      const call = typeof callOrId === 'object' && callOrId?.status === 'ringing' ? callOrId : await getCall(callId);
      if (!call || call.status !== 'ringing' || call.callee_id !== auth.userId || calls.active) return;
      if (Date.now() - Date.parse(call.created_at) > RING_MS) return;
      const type = callTypeOf(call) === 'video' || videoHint(signal) ? 'video' : 'audio';
      const normalizedCall = type === 'video' ? { ...call, mode: 'video', callType: 'video', videoEnabled: true, isVideo: true } : call;
      calls.active = new CallScreen({ call: normalizedCall, peer: call.caller_id, callType: type, incoming: true });
    } catch {}
  },

  async handleNotification(callId, action = '', hint = null) {
    if (!auth.signedIn()) return;
    if (!['answer', 'decline'].includes(action)) return calls.ring(callId, hint);
    try {
      const call = await getCall(callId);
      if (!call || call.status !== 'ringing' || call.callee_id !== auth.userId) return;
      if (action === 'decline') {
        await callApi('decline', { id: call.id });
        return;
      }
      if (calls.active) return;
      const type = callTypeOf(call) === 'video' || videoHint(hint) ? 'video' : 'audio';
      const normalizedCall = type === 'video' ? { ...call, mode: 'video', callType: 'video', videoEnabled: true, isVideo: true } : call;
      calls.active = new CallScreen({ call: normalizedCall, peer: call.caller_id, callType: type, incoming: true });
      await calls.active.acceptFromNotification();
    } catch (error) { console.warn('[call] Notification action failed.', error); }
  },

  /** Listens for incoming calls while signed in. */
  watch() {
    if (calls.watching) return;
    calls.watching = true;
    let channel = null;
    const listen = async () => {
      if (!auth.signedIn()) return;
      const me = auth.userId;
      try {
        const sb = await supabase();
        if (auth.userId !== me) return;
        channel = sb.channel(`mw-calls-${me}`).on('broadcast', { event: 'call' }, ({ payload }) => {
          if (!payload?.id) return;
          if (calls.active?.call?.id === payload.id) calls.active.nudge(payload.kind);
          else if (payload.kind === 'ring') calls.ring(payload.id, payload);
        }).subscribe();
      } catch {}
    };
    const poll = () => {
      if (!auth.signedIn() || calls.active || document.visibilityState === 'hidden') return;
      callApi('incoming').then(result => result?.call && calls.ring(result.call)).catch(() => {});
    };
    const resume = () => {
      if (document.visibilityState === 'hidden') return;
      calls.active?.onAppResume();
      poll();
    };
    listen(); poll();
    setInterval(poll, 15000);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pageshow', resume);
    window.addEventListener('focus', resume);
    bus.on('auth', async () => {
      if (channel) { try { (await supabase()).removeChannel(channel); } catch {} channel = null; }
      if (!auth.signedIn()) calls.active?.hangUp('ended');
      listen(); poll();
    });
  },
};
