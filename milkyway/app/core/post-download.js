import { t } from './i18n.js';

const BRAND_MARK_SRC = new URL('../../brand/milkyway-watermark-galaxy.webp', import.meta.url).href;

const VIDEO_WATERMARK_MAX_BYTES = 60 * 1024 * 1024;
const VIDEO_WATERMARK_MAX_SECONDS = 180;
const VIDEO_MIME_TYPES = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
const MIME_EXTENSIONS = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-m4v': 'm4v',
  'video/ogg': 'ogv',
};
const EXTENSION_MIMES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/x-m4v', ogv: 'video/ogg',
};

function extensionFor(url, blob, kind) {
  const expectedType = kind === 'video' ? 'video/' : 'image/';
  const blobMime = String(blob?.type || '').toLowerCase().split(';', 1)[0];
  if (blobMime.startsWith(expectedType) && MIME_EXTENSIONS[blobMime]) return MIME_EXTENSIONS[blobMime];
  let urlExtension = '';
  try { urlExtension = /\.([a-z0-9]+)$/i.exec(new URL(url).pathname)?.[1]?.toLowerCase() || ''; } catch {}
  if (EXTENSION_MIMES[urlExtension]?.startsWith(expectedType)) return urlExtension;
  return kind === 'video' ? 'mp4' : 'jpg';
}

function mimeTypeForUrl(url, kind) {
  const extension = extensionFor(url, null, kind);
  return EXTENSION_MIMES[extension] || (kind === 'video' ? 'video/mp4' : 'image/jpeg');
}

function mediaFilename(url, blob, kind, postId) {
  return `MilkyWay-${String(postId || 'Orbit-post').replace(/[^a-z0-9_-]/gi, '').slice(0, 60) || 'Orbit-post'}.${extensionFor(url, blob, kind)}`;
}

function saveBlob(blob, filename) {
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}

function triggerDirectDownload(url, filename) {
  const address = new URL(url, location.href);
  address.searchParams.set('download', filename);
  const link = document.createElement('a');
  link.href = address.href;
  link.download = filename;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  document.body.append(link);
  link.click();
  link.remove();
}

function androidDownloadBridge() {
  const capacitor = globalThis.Capacitor;
  if (!capacitor?.isNativePlatform?.() || capacitor.getPlatform?.() !== 'android') return null;
  return capacitor.Plugins?.MilkyWayNative || capacitor.registerPlugin?.('MilkyWayNative') || null;
}

async function downloadOnAndroid(plugin, { url, postId, kind, onProgress }) {
  const filename = mediaFilename(url, null, kind, postId);
  let queued;
  try {
    queued = await plugin.enqueueMediaDownload({
      url,
      filename,
      mimeType: mimeTypeForUrl(url, kind),
    });
  } catch (error) {
    if (/storage permission/i.test(String(error?.message || error || ''))) {
      throw Object.assign(new Error(t('downloadPermissionDenied')), { code: 'DOWNLOAD_PERMISSION_DENIED' });
    }
    throw error;
  }
  const downloadId = String(queued?.downloadId || '');
  if (!/^\d+$/.test(downloadId) || typeof plugin.getMediaDownloadStatus !== 'function') {
    throw new Error(t('downloadFailed'));
  }

  while (true) {
    const snapshot = await plugin.getMediaDownloadStatus({ downloadId });
    const status = snapshot?.status;
    const bytesDownloaded = Math.max(0, Number(snapshot?.bytesDownloaded) || 0);
    const totalBytes = Number(snapshot?.totalBytes) || 0;
    const percent = totalBytes > 0
      ? Math.min(99, Math.max(0, Math.floor(bytesDownloaded / totalBytes * 100)))
      : null;
    if (status === 'completed') {
      onProgress?.({ phase: 'download', percent: 100 });
      return { native: true, watermarked: false };
    }
    if (status === 'failed') {
      throw new Error(`Android media download failed (${Number(snapshot?.reason) || 0}).`);
    }
    if (!['pending', 'running', 'paused'].includes(status)) throw new Error(t('downloadFailed'));
    onProgress?.({ phase: 'download', percent });
    await new Promise(resolve => setTimeout(resolve, 750));
  }
}

async function fetchMedia(url, onProgress) {
  const response = await fetch(url);
  if (!response.ok) {
    throw Object.assign(new Error(`Media request failed (${response.status}).`), { mediaHttpStatus: response.status });
  }
  if (response.type === 'opaque') throw new Error('The media response is not readable by this browser.');
  const total = Number(response.headers.get('content-length')) || 0;
  let loaded = 0;
  let estimate = 0;
  let timer = 0;
  const report = percent => onProgress?.({ phase: 'download', percent: Math.min(99, Math.max(0, Math.floor(percent))) });
  if (!total) {
    timer = setInterval(() => {
      estimate = Math.min(92, estimate + Math.max(1, (92 - estimate) * 0.035));
      report(estimate);
    }, 180);
  }
  try {
    if (!response.body?.getReader) {
      const blob = await response.blob();
      onProgress?.({ phase: 'download', percent: 100 });
      return blob;
    }
    const reader = response.body.getReader();
    const chunks = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      if (total) report(loaded / total * 100);
    }
    const blob = new Blob(chunks, { type: response.headers.get('content-type') || '' });
    onProgress?.({ phase: 'download', percent: 100 });
    return blob;
  } finally {
    clearInterval(timer);
  }
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Could not load the MilkyWay watermark.'));
    image.src = src;
  });
}

async function blobImage(blob) {
  if (typeof createImageBitmap === 'function') return createImageBitmap(blob);
  const url = URL.createObjectURL(blob);
  try {
    const image = await loadImage(url);
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function canvasBlob(canvas, type) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Image watermark export failed.')), type, 0.94);
  });
}

async function watermarkImage(blob) {
  const source = await blobImage(blob);
  const width = source.width || source.naturalWidth;
  const height = source.height || source.naturalHeight;
  if (!width || !height) throw new Error('Downloaded image has no dimensions.');
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Image watermark canvas is unavailable.');
  try {
    const logo = await loadImage(BRAND_MARK_SRC);
    context.drawImage(source, 0, 0, width, height);
    const markWidth = Math.min(150, Math.max(48, width * 0.14));
    const markHeight = markWidth * logo.naturalHeight / logo.naturalWidth;
    const margin = Math.max(12, width * 0.025);
    context.save();
    context.globalAlpha = 0.86;
    context.shadowColor = 'rgba(0,0,0,.7)';
    context.shadowBlur = Math.max(5, markWidth * 0.08);
    context.drawImage(logo, width - markWidth - margin, height - markHeight - margin, markWidth, markHeight);
    context.restore();
    const requestedType = ['image/png', 'image/webp'].includes(blob.type) ? blob.type : 'image/jpeg';
    return await canvasBlob(canvas, requestedType);
  } finally {
    source.close?.();
    canvas.width = 0;
    canvas.height = 0;
  }
}

function waitForMedia(video, eventName, timeoutMs) {
  if ((eventName === 'loadedmetadata' && video.readyState >= 1)
    || (eventName === 'ended' && video.ended)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('Video watermarking timed out.')), timeoutMs);
    const finish = error => {
      clearTimeout(timer);
      video.removeEventListener(eventName, onReady);
      video.removeEventListener('error', onError);
      error ? reject(error) : resolve();
    };
    const onReady = () => finish();
    const onError = () => finish(new Error('Downloaded video could not be decoded.'));
    video.addEventListener(eventName, onReady, { once: true });
    video.addEventListener('error', onError, { once: true });
  });
}

async function watermarkVideo(blob, onProgress, audioContext, audioReady) {
  const Recorder = window.MediaRecorder;
  if (!Recorder || !HTMLCanvasElement.prototype.captureStream) return null;
  if (blob.size > VIDEO_WATERMARK_MAX_BYTES) return null;
  const mimeType = VIDEO_MIME_TYPES.find(type => Recorder.isTypeSupported?.(type));
  if (!mimeType) return null;

  const objectUrl = URL.createObjectURL(blob);
  const video = document.createElement('video');
  const canvas = document.createElement('canvas');
  let videoStream, canvasStream, audioSource, audioDestination, recorder, frame = 0;
  try {
    video.preload = 'auto';
    video.playsInline = true;
    video.muted = true;
    video.src = objectUrl;
    video.load();
    await waitForMedia(video, 'loadedmetadata', 12_000);
    const duration = Number(video.duration);
    if (!Number.isFinite(duration) || duration <= 0 || duration > VIDEO_WATERMARK_MAX_SECONDS) return null;
    const scale = Math.min(1, 1280 / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const context = canvas.getContext('2d');
    if (!context || !video.videoWidth || !video.videoHeight) return null;
    const logo = await loadImage(BRAND_MARK_SRC);
    const markWidth = Math.min(150, Math.max(48, canvas.width * 0.14));
    const markHeight = markWidth * logo.naturalHeight / logo.naturalWidth;
    const margin = Math.max(12, canvas.width * 0.025);

    const capture = video.captureStream || video.mozCaptureStream;
    if (typeof capture !== 'function') return null;
    videoStream = capture.call(video);
    const sourceAudio = videoStream.getAudioTracks();
    canvasStream = canvas.captureStream(30);
    const stream = canvasStream;
    if (sourceAudio.length) {
      if (!audioContext) return null;
      await audioReady;
      if (audioContext.state !== 'running') return null;
      audioSource = audioContext.createMediaElementSource(video);
      audioDestination = audioContext.createMediaStreamDestination();
      audioSource.connect(audioDestination);
      audioDestination.stream.getAudioTracks().forEach(track => stream.addTrack(track));
    }
    if (!stream.getVideoTracks().length) return null;

    const draw = () => {
      if (video.readyState >= 2) {
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        context.save();
        context.globalAlpha = 0.86;
        context.shadowColor = 'rgba(0,0,0,.7)';
        context.shadowBlur = Math.max(5, markWidth * 0.08);
        context.drawImage(logo, canvas.width - markWidth - margin, canvas.height - markHeight - margin, markWidth, markHeight);
        context.restore();
        onProgress?.({ phase: 'watermark', percent: Math.min(99, Math.floor(video.currentTime / duration * 100)) });
      }
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    recorder = new Recorder(stream, { mimeType, videoBitsPerSecond: 4_000_000, audioBitsPerSecond: 128_000 });
    const recording = new Promise((resolve, reject) => {
      const chunks = [];
      recorder.addEventListener('dataavailable', event => { if (event.data?.size) chunks.push(event.data); });
      recorder.addEventListener('error', () => reject(new Error('Video watermark recording failed.')), { once: true });
      recorder.addEventListener('stop', () => resolve(new Blob(chunks, { type: recorder.mimeType || mimeType })), { once: true });
    });
    recording.catch(() => {});
    const ended = waitForMedia(video, 'ended', duration * 1000 + 15_000);
    ended.catch(() => {});
    recorder.start(500);
    await video.play();
    video.muted = false;
    await ended;
    recorder.stop();
    const output = await recording;
    if (!output.size) return null;
    onProgress?.({ phase: 'watermark', percent: 100 });
    return output;
  } finally {
    cancelAnimationFrame(frame);
    if (recorder?.state && recorder.state !== 'inactive') {
      try { recorder.stop(); } catch (error) { console.warn('[download] video recorder cleanup failed', error); }
    }
    for (const stream of [videoStream, canvasStream]) stream?.getTracks().forEach(track => track.stop());
    audioDestination?.stream.getTracks().forEach(track => track.stop());
    audioSource?.disconnect();
    video.pause();
    video.removeAttribute('src');
    video.load();
    canvas.width = 0;
    canvas.height = 0;
    URL.revokeObjectURL(objectUrl);
  }
}

/** Downloads an Orbit image/video with progress and a best-effort embedded MilkyWay watermark. */
export async function downloadPostMedia({ url, postId, kind, onProgress } = {}) {
  if (!url || !['image', 'video'].includes(kind)) throw new Error('This post has no downloadable media.');
  let address;
  try { address = new URL(url, location.href); } catch { throw new Error('The post media URL is invalid.'); }
  if (!['http:', 'https:'].includes(address.protocol)) throw new Error('The post media URL is invalid.');

  const nativePlugin = androidDownloadBridge();
  if (nativePlugin) {
    if (typeof nativePlugin.enqueueMediaDownload !== 'function'
      || typeof nativePlugin.getMediaDownloadStatus !== 'function') throw new Error(t('downloadFailed'));
    return downloadOnAndroid(nativePlugin, { url: address.href, postId, kind, onProgress });
  }

  const AudioContext = window.AudioContext || window.webkitAudioContext;
  let audioContext = null;
  let audioReady = Promise.resolve();
  if (kind === 'video' && window.MediaRecorder && HTMLCanvasElement.prototype.captureStream && AudioContext) {
    try {
      audioContext = new AudioContext();
      audioReady = audioContext.resume().catch(error => {
        console.warn('[download] audio capture could not start', error);
      });
    } catch (error) {
      console.warn('[download] audio capture is unavailable', error);
    }
  }
  try {
    let source;
    try {
      source = await fetchMedia(address.href, onProgress);
    } catch (error) {
      if (error?.mediaHttpStatus) throw error;
      console.warn('[download] media fetch unavailable; requesting a direct attachment download', error);
      triggerDirectDownload(address.href, mediaFilename(address.href, null, kind, postId));
      return { direct: true, watermarked: false };
    }

    let output = source;
    let watermarked = false;
    if (kind === 'image') {
      try {
        output = await watermarkImage(source);
        watermarked = true;
      } catch (error) {
        console.warn('[download] image watermark unavailable; saving the original image', error);
      }
    } else {
      try {
        output = await watermarkVideo(source, onProgress, audioContext, audioReady);
        watermarked = Boolean(output);
      } catch (error) {
        console.warn('[download] video watermark unavailable; saving the original video', error);
        output = null;
      }
    }
    output ||= source;
    const filename = mediaFilename(address.href, output, kind, postId);
    saveBlob(output, filename);
    return { native: false, direct: false, watermarked };
  } finally {
    if (audioContext && audioContext.state !== 'closed') {
      await audioContext.close().catch(error => console.warn('[download] audio cleanup failed', error));
    }
  }
}
