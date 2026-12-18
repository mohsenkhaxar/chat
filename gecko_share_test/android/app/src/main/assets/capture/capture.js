// Runs in every page. On "start" it captures the playing <video>, sends it
// through a real WebRTC encode/decode between two local peers, and reports stats.
const port = browser.runtime.connectNative('browser');
const send = m => port.postMessage(m);
const log = message => send({ type: 'log', message }); // shown in logcat only

let source, stream, sender, a, b, timer, overlay, restartTimer, lostTimer, rateTimer, stateTimer, cover;
let floating = false;
let sourceReset = false;
let settings = { maxMbps: 8, codec: 'H264', quality: 'hd720', remote: false };
let showReceived = true;

const findVideo = () => [...document.querySelectorAll('video')]
  .filter(v => v !== overlay && v !== cover && v.videoWidth && !v.paused)
  .sort((x, y) => y.videoWidth * y.videoHeight - x.videoWidth * x.videoHeight)[0];

function closePeers() {
  copier.stop();
  clearInterval(stateTimer);
  clearInterval(timer);
  clearTimeout(lostTimer);
  clearInterval(rateTimer);
  a?.close();
  b?.close();
  a = b = undefined;
}

// While the app floats over another app its controls can't be reached, so a pause
// comes from the page, not the user.
const keepPlaying = () => source?.play().catch(e => log(`resume: ${e.message}`));

// Don't let the page react to the app being in the background.
for (const type of ['visibilitychange', 'webkitvisibilitychange', 'pagehide', 'blur', 'freeze']) {
  window.addEventListener(type, e => {
    if (!floating || !source) return;
    log(`blocked ${type}, hidden=${document.hidden}`);
    e.stopImmediatePropagation();
  }, true);
}

// Players swap or reset their <video> for ads, errors and the next video.
function onSourceReset() {
  log('the player reset its video');
  sourceReset = true;
  if (stream) stream.onaddtrack = null;
}
const onPlaying = e => {
  if (!source || e.target === overlay || e.target === cover) return;
  if (e.target === source && !sourceReset) return;
  if (findVideo() !== e.target) return; // a smaller preview started
  log('capturing the new video');
  start().catch(reportError);
};
// timeupdate covers a video whose size was not known yet when it began.
document.addEventListener('playing', onPlaying, true);
document.addEventListener('timeupdate', e => sourceReset && onPlaying(e), true);

// Shows black instead of the video on this phone; the stream is not affected.
let hideStyle;
function setHidden(on) {
  hideStyle?.remove();
  hideStyle = undefined;
  if (!on) return;
  hideStyle = document.createElement('style');
  // visibility keeps the video's size, so the page doesn't notice a change.
  hideStyle.textContent = `
    video { visibility: hidden !important; }
    .html5-video-player, #player-container-id, #player { background: #000 !important; }`;
  document.documentElement.append(hideStyle);
}

// Mutes the page's videos on this phone only; the viewer still gets the sound.
let muted = false;
const isPageVideo = v => v !== overlay && v !== cover && v.matches?.('video, audio');
function setMuted(on) {
  const changed = muted !== on;
  muted = on;
  if (!changed) return;
  if (on) document.querySelectorAll('video, audio').forEach(v => { if (isPageVideo(v)) v.muted = true; });
  else if (source ?? findVideo()) (source ?? findVideo()).muted = false;
}
for (const type of ['playing', 'volumechange']) {
  document.addEventListener(type, e => {
    if (muted && isPageVideo(e.target) && !e.target.muted) e.target.muted = true;
  }, true);
}

function setFloating(on) {
  floating = on;
  source?.removeEventListener('pause', keepPlaying);
  cover?.remove();
  cover = undefined;
  if (!on || !source || source.paused) return;
  source.addEventListener('pause', keepPlaying);
  if (!stream) return; // copy mode has no decoded picture to show
  // The floating window shows the top 16:9 part of the page: fill it with the video.
  cover = document.createElement('video');
  cover.muted = true;
  cover.autoplay = true;
  cover.style.cssText = 'position:fixed;left:0;top:0;width:100vw;height:56.25vw;z-index:2147483647;background:#000;object-fit:contain';
  cover.srcObject = new MediaStream(stream.getVideoTracks());
  document.documentElement.append(cover);
}

function stop() {
  source?.removeEventListener('emptied', onSourceReset);
  source?.removeEventListener('pause', keepPlaying);
  cover?.remove();
  cover = undefined;
  sourceReset = false;
  clearTimeout(restartTimer);
  closePeers();
  if (stream) stream.onaddtrack = null;
  stream?.getTracks().forEach(t => t.stop());
  overlay?.remove();
  source = stream = sender = overlay = undefined;
}

function showOverlay(received) {
  if (!overlay) {
    overlay = document.createElement('video');
    overlay.muted = true;
    overlay.autoplay = true;
    overlay.playsInline = true;
    overlay.style.cssText = 'position:fixed;left:0;bottom:0;width:100vw;z-index:2147483647;background:#000;border-top:3px solid #0f0';
    document.documentElement.append(overlay);
  }
  if (overlay.srcObject === received) return; // called once per track
  overlay.srcObject = received;
  overlay.style.visibility = showReceived ? 'visible' : 'hidden';
  overlay.play().catch(e => log(`Received video did not play: ${e.message}`));
}

// Finds each side's public address, for a direct connection over the internet.
// Networks that block direct connections need a relay (TURN server) added here.
const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];
let offerId; // answers to older offers are ignored

const gathered = pc => new Promise(done => {
  setTimeout(done, 5000); // a blocked address server must not hold up the rest
  const check = () => pc.iceGatheringState === 'complete' && done();
  pc.onicegatheringstatechange = check;
  check();
});

async function readStats(pc) {
  const list = [];
  // Firefox isolates content scripts from page objects: the report can't be
  // iterated directly, and its callback has to be exported to the page.
  const stats = await pc.getStats();
  stats.wrappedJSObject.forEach(exportFunction(s => { list.push(s); }, window));
  return list;
}

function sendOffer(pa) {
  offerId = crypto.randomUUID();
  send({ type: 'signal', data: { type: 'offer', offer: offerId, sdp: pa.localDescription.sdp } });
}

// Sends the capture to the desktop viewer, or to a second local peer without one.
async function connect() {
  closePeers();
  const pa = a = new RTCPeerConnection(settings.online ? { iceServers: ICE_SERVERS } : {});
  pa.oniceconnectionstatechange = () => {
    log(`ICE ${pa.iceConnectionState}`);
    clearTimeout(lostTimer);
    if (!settings.remote || !/^(disconnected|failed)$/.test(pa.iceConnectionState)) return;
    // Short Wi-Fi drops recover alone; otherwise start a new connection.
    lostTimer = setTimeout(() => {
      log('reconnecting');
      connect().catch(reportError);
    }, 3000);
  };

  if (settings.mode === 'copy') return connectCopy(pa);

  for (const t of stream.getTracks()) {
    if (t.readyState !== 'live') continue;
    const s = pa.addTrack(t, stream);
    if (t.kind === 'video') sender = s;
  }
  if (!pa.getSenders().includes(sender)) return; // video may arrive later, see onaddtrack

  const codecs = RTCRtpSender.getCapabilities('video').codecs;
  const wanted = c => c.mimeType.toLowerCase() === `video/${settings.codec}`.toLowerCase();
  if (codecs.some(wanted)) {
    pa.getTransceivers().find(t => t.sender === sender)
      .setCodecPreferences([...codecs.filter(wanted), ...codecs.filter(c => !wanted(c))]);
  } else {
    log(`${settings.codec} is not available`);
  }

  await pa.setLocalDescription(await pa.createOffer());
  await gathered(pa);
  if (a !== pa) return;
  if (settings.remote) {
    sendOffer(pa);
    return; // continues in accept() when the viewer answers
  }
  const pb = b = new RTCPeerConnection();
  pb.ontrack = e => showOverlay(e.streams[0]);
  await pb.setRemoteDescription({ type: 'offer', sdp: pa.localDescription.sdp });
  await pb.setLocalDescription(await pb.createAnswer());
  await gathered(pb);
  await accept(pb.localDescription.sdp);
}

// Answers the viewer's requests for pieces of a plain video file. The phone does
// the downloading, because the site may only allow this browser session.
function serveFile(channel, url, flow) {
  const PIECE = 64 * 1024;
  channel.bufferedAmountLowThreshold = 512 * 1024;

  async function answer({ id, start, end }) {
    const response = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, credentials: 'include' });
    if (response.status !== 206) {
      response.body?.cancel().catch(() => {});
      throw new Error(response.ok ? 'this site does not allow loading parts of the file' : `the site refused the file (${response.status})`);
    }
    const data = new Uint8Array(await response.arrayBuffer());
    flow.waiting += data.length;
    channel.send(JSON.stringify({
      id,
      size: data.length,
      total: +/\/(\d+)/.exec(response.headers.get('content-range') ?? '')?.[1],
      type: response.headers.get('content-type') ?? 'video/mp4',
    }));
    for (let i = 0; i < data.length; i += PIECE) {
      if (channel.readyState !== 'open') return;
      if (channel.bufferedAmount > 1024 * 1024) {
        await new Promise(done => {
          channel.onbufferedamountlow = done;
          channel.onclose = done;
        });
      }
      const piece = data.slice(i, i + PIECE);
      channel.send(piece);
      flow.sent += piece.length;
      flow.waiting -= piece.length;
    }
  }

  // One answer at a time, so that the pieces of two answers never mix.
  let jobs = Promise.resolve();
  channel.onmessage = e => {
    const request = JSON.parse(e.data);
    jobs = jobs.then(() => answer(request)).catch(error => {
      log(`file: ${error.message}`);
      if (channel.readyState === 'open') channel.send(JSON.stringify({ id: request.id, error: error.message }));
    });
  };
}

// Sends subtitles that the page loaded as a standard text track.
function sendSubtitles(channel) {
  const track = [...source.textTracks].find(t => t.mode !== 'disabled' && t.cues?.length);
  const key = track ? `${track.label}/${track.language}/${track.cues.length}` : '';
  if (key === channel.subtitleKey) return;
  channel.subtitleKey = key;
  const cues = track ? [...Array(track.cues.length).keys()].map(i => track.cues[i])
    .map(c => [c.startTime, c.endTime, String(c.text ?? '')]) : [];
  channel.send(JSON.stringify({ subtitles: 'reset', label: track?.label ?? '', language: track?.language ?? '' }));
  for (let i = 0; i < cues.length; i += 100) {
    channel.send(JSON.stringify({ subtitles: cues.slice(i, i + 100) }));
  }
}

// Sends the original compressed video over a data channel: what the page's player
// feeds the browser, or the file itself. The viewer follows this player's position.
async function connectCopy(pa) {
  if (!settings.remote) throw new Error('Copy mode needs a viewer');
  const file = /^https?:/.test(source.currentSrc) ? source.currentSrc : undefined;
  if (!file && !copier.available()) throw new Error(`No copied data for this video${copier.error ? ` (${copier.error})` : ''}`);
  const media = pa.createDataChannel(file ? 'file' : 'media');
  const state = pa.createDataChannel('state');
  const PIECE = 64 * 1024;
  const queue = [];
  const flow = { sent: 0, waiting: 0 };
  let busy = false;
  media.bufferedAmountLowThreshold = 512 * 1024;

  async function pump() {
    if (busy) return;
    busy = true;
    while (queue.length && media.readyState === 'open') {
      const { data, init, segment, ...header } = queue.shift();
      media.send(JSON.stringify({ ...header, size: data?.length ?? 0 }));
      for (let i = 0; data && i < data.length; i += PIECE) {
        if (media.bufferedAmount > 1024 * 1024) {
          await new Promise(done => {
            media.onbufferedamountlow = done;
            media.onclose = done;
          });
          if (media.readyState !== 'open') break;
        }
        const piece = data.slice(i, i + PIECE);
        media.send(piece);
        flow.sent += piece.length;
        flow.waiting -= piece.length;
      }
    }
    busy = false;
  }
  if (file) serveFile(media, file, flow);
  else media.onopen = () => copier.start(op => {
    queue.push(op);
    flow.waiting += op.data?.length ?? 0;
    pump().catch(reportError);
  });

  const sendState = () => {
    if (a === pa && source && state.readyState === 'open') {
      state.send(JSON.stringify({ sent: performance.now(), time: source.currentTime, paused: source.paused, rate: source.playbackRate }));
      sendSubtitles(state);
    }
  };
  clearInterval(stateTimer);
  stateTimer = setInterval(sendState, 500);

  let last = 0, lastFrames = 0, lastAt = performance.now();
  clearInterval(timer);
  timer = setInterval(() => {
    if (a !== pa || !source) return;
    const now = performance.now(), seconds = (now - lastAt) / 1000;
    const frames = source.getVideoPlaybackQuality();
    send({
      type: 'stats',
      remote: true,
      source: `${source.videoWidth}x${source.videoHeight}`,
      size: `${file ? 'file' : 'copy'}, ${(flow.waiting / 1e6).toFixed(1)} MB waiting`,
      fps: Math.round((frames.totalVideoFrames - lastFrames) / seconds), // shown on the phone
      mbps: +((flow.sent - last) * 8 / 1e6 / seconds).toFixed(2),
      codec: file ? 'original file' : copier.types(),
      frames: frames.totalVideoFrames,
      dropped: frames.droppedVideoFrames,
      audio: !!file || copier.types().includes('audio'),
      ice: pa.iceConnectionState,
      playing: !source.paused,
      time: Math.round(source.currentTime),
      note: copier.error,
    });
    last = flow.sent;
    lastFrames = frames.totalVideoFrames;
    lastAt = now;
  }, 1000);

  await pa.setLocalDescription(await pa.createOffer());
  await gathered(pa);
  if (a === pa) sendOffer(pa);
}

async function accept(sdp) {
  const pa = a, pb = b;
  if (pa?.signalingState !== 'have-local-offer') return;
  if (settings.mode === 'copy') return pa.setRemoteDescription({ type: 'answer', sdp });
  // Chrome advertises H264 level 3.1 (720p30) but decodes more; ask for level 4.2.
  sdp = sdp.replace(/(profile-level-id=[0-9a-f]{4})1f/gi, '$12a');
  await pa.setRemoteDescription({ type: 'answer', sdp });
  // Gecko reports about 140% encoder load at any frame rate, so it would keep
  // cutting the rate, from 60 to 3 fps in a minute or two. Passing through
  // 'balanced' clears those limits; the second step keeps the full resolution.
  const limitSender = async () => {
    for (const preference of ['balanced', 'maintain-resolution']) {
      const p = sender.getParameters();
      if (p.encodings?.length) p.encodings[0].maxBitrate = settings.maxMbps * 1e6;
      p.degradationPreference = preference;
      await sender.setParameters(p);
    }
  };
  await limitSender();
  clearInterval(rateTimer);
  rateTimer = setInterval(() => {
    if (a === pa) limitSender().catch(e => log(`rate reset: ${e.message}`));
  }, 4000);

  let last;
  const report = async () => {
    const list = await readStats(pb ?? pa);
    if (a !== pa) return;
    const v = list.find(s => s.type === (pb ? 'inbound-rtp' : 'outbound-rtp') && s.kind === 'video');
    const bytes = s => (pb ? s.bytesReceived : s.bytesSent);
    const mbps = v && last ? (bytes(v) - bytes(last)) * 8 / (v.timestamp - last.timestamp) / 1000 : 0;
    last = v;
    send({
      type: 'stats',
      remote: !pb,
      source: `${source.videoWidth}x${source.videoHeight}`,
      size: v?.frameWidth ? `${v.frameWidth}x${v.frameHeight}` : '-',
      fps: Math.round(v?.framesPerSecond ?? 0),
      mbps: +mbps.toFixed(2),
      codec: list.find(s => s.id === v?.codecId)?.mimeType ?? '-',
      frames: (pb ? v?.framesDecoded : v?.framesEncoded) ?? 0,
      audio: stream.getAudioTracks().some(t => t.readyState === 'live'),
      ice: pa.iceConnectionState,
      playing: !source.paused,
      time: Math.round(source.currentTime),
    });
  };
  clearInterval(timer);
  timer = setInterval(() => report().catch(e => {
    clearInterval(timer);
    reportError(e);
  }), 1000);
}

// YouTube picks a low quality for a small player. This asks its player for more;
// it is an unofficial call, so ignore it if it is missing.
function requestQuality() {
  try {
    const player = document.getElementById('movie_player')?.wrappedJSObject;
    player?.setPlaybackQualityRange?.(settings.quality, settings.quality);
  } catch (e) {
    log(`quality: ${e.message}`);
  }
}

const reportError = e => send({ type: 'error', message: `${e.name}: ${e.message}` });

async function start() {
  const video = findVideo();
  if (!video) {
    if (window === window.top) send({ type: 'error', message: 'No playing video found in this page' });
    return;
  }
  stop();
  source = video;
  source.addEventListener('emptied', onSourceReset);
  if (settings.mode === 'copy') return connect();
  stream = video.mozCaptureStream();
  // Ads and quality changes can swap the tracks, so reconnect with the new ones.
  stream.onaddtrack = () => {
    clearTimeout(restartTimer);
    restartTimer = setTimeout(() => connect().catch(reportError), 300);
  };
  setFloating(floating);
  await connect();
}

port.onMessage.addListener(m => {
  if (m.cmd === 'start') {
    settings = m;
    requestQuality();
    start().catch(reportError);
  }
  if (m.cmd === 'signal' && source && settings.remote) {
    if (m.data.type === 'ready') connect().catch(reportError); // a viewer just opened
    if (m.data.type === 'answer' && (m.data.offer ?? offerId) === offerId) accept(m.data.sdp).catch(reportError);
  }
  if (m.cmd === 'stop') stop();
  if (m.cmd === 'mute') setMuted(m.value);
  if (m.cmd === 'floating') setFloating(m.value);
  if (m.cmd === 'hide') setHidden(m.value);
  if (m.cmd === 'show') {
    showReceived = m.value;
    if (overlay) overlay.style.visibility = showReceived ? 'visible' : 'hidden';
  }
});
