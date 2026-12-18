// Copies the compressed audio and video that the page's player hands to the
// browser (Media Source Extensions), so it can be sent on without re-encoding.
// Runs before the page's scripts. capture.js uses `copier`.
var copier = (() => {
  const LIMIT = 64 * 1024 * 1024; // remembered per track, for a viewer that joins late
  const groups = new WeakMap(); // MediaSource -> { tracks }
  const tracks = new WeakMap(); // SourceBuffer -> track
  const raw = o => o.wrappedJSObject ?? o;
  let current; // the MediaSource that the player filled last
  let sink;

  const starts = (d, ...bytes) => bytes.every((b, i) => d[i] === b);
  const boxType = d => String.fromCharCode(...d.subarray(4, 8));
  const isInit = d => starts(d, 0x1a, 0x45, 0xdf, 0xa3) || boxType(d) === 'ftyp';
  // A WebM cluster or MP4 fragment: playback can begin here.
  const isSegment = d => starts(d, 0x1f, 0x43, 0xb6, 0x75) || ['moof', 'styp', 'sidx'].includes(boxType(d));

  function remember(track, op) {
    track.ops.push(op);
    track.bytes += op.data?.length ?? 0;
    while (track.bytes > LIMIT) {
      const from = track.ops.findIndex((o, i) => i > 1 && o.segment);
      if (from < 0) return;
      const init = track.ops.slice(0, from).findLast(o => o.init);
      const kept = [...(init ? [init] : []), ...track.ops.slice(from)];
      if (kept.length >= track.ops.length) return;
      track.ops = kept;
      track.bytes = kept.reduce((n, o) => n + (o.data?.length ?? 0), 0);
    }
  }

  function emit(track, op) {
    remember(track, op);
    if (current !== track.group) {
      current = track.group;
      replay();
    } else {
      sink?.(op);
    }
  }

  function replay() {
    if (!sink || !current) return;
    sink({ op: 'reset' });
    for (const t of current.tracks) sink({ op: 'track', track: t.index, type: t.type });
    for (const t of current.tracks) for (const op of t.ops) sink(op);
  }

  function hook(proto, name, before, after) {
    const original = proto[name];
    proto[name] = exportFunction(function (...args) {
      try { before?.(raw(this), ...args); } catch (e) { copier.error = `${name}: ${e.message}`; }
      // Not apply(): the page may not read an array that belongs to this script.
      const result = original.call(this, ...args);
      try { after?.(raw(this), result, ...args); } catch (e) { copier.error = `${name}: ${e.message}`; }
      return result;
    }, window);
  }

  const page = window.wrappedJSObject;
  if (page.MediaSource) {
    hook(page.MediaSource.prototype, 'addSourceBuffer', null, (ms, buffer, type) => {
      let group = groups.get(ms);
      if (!group) groups.set(ms, group = { tracks: [] });
      const track = { index: group.tracks.length, type: String(type), group, ops: [], bytes: 0 };
      group.tracks.push(track);
      tracks.set(raw(buffer), track);
      if (group === current) sink?.({ op: 'track', track: track.index, type: track.type });
    });
    hook(page.SourceBuffer.prototype, 'appendBuffer', (buffer, input) => {
      const track = tracks.get(buffer);
      if (!track) { copier.error = 'unknown buffer'; return; }
      const view = input.buffer
        ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
        : new Uint8Array(input);
      const data = new Uint8Array(view.length);
      data.set(view);
      if (!data.length) return;
      emit(track, {
        op: 'append', track: track.index, offset: buffer.timestampOffset, data,
        init: isInit(data), segment: isSegment(data),
      });
    });
    hook(page.SourceBuffer.prototype, 'abort', buffer => {
      const track = tracks.get(buffer);
      if (track) emit(track, { op: 'abort', track: track.index });
    });
    hook(page.SourceBuffer.prototype, 'changeType', (buffer, type) => {
      const track = tracks.get(buffer);
      if (track) emit(track, { op: 'type', track: track.index, type: String(type) });
    });
  }

  return {
    error: undefined,
    available: () => !!current?.tracks.some(t => t.bytes),
    types: () => current?.tracks.map(t => t.type).join(' + ') ?? '-',
    /** Sends everything remembered, then every new operation, to `fn`. */
    start(fn) { sink = fn; replay(); },
    stop() { sink = undefined; },
  };
})();
