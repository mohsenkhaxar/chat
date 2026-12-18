import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

import 'peer_link.dart';

void main() =>
    runApp(MaterialApp(theme: ThemeData.dark(), home: const CaptureTestPage()));

class CaptureTestPage extends StatefulWidget {
  const CaptureTestPage({super.key});

  @override
  State<CaptureTestPage> createState() => _CaptureTestPageState();
}

class _CaptureTestPageState extends State<CaptureTestPage> {
  static const _channel = MethodChannel('gecko');

  // tool/viewer.dart on the computer, reached over USB with `adb reverse`.
  static const _viewerUrl = 'ws://localhost:8090/phone';
  WebSocket? _viewer;

  // The other person enters the same two IDs, the other way round, in watch.html.
  final _myId = TextEditingController();
  final _peerId = TextEditingController();
  PeerLink? _peer;
  String? _watcher; // who is watching, and the page load they asked from
  String? _watcherPage;
  DateTime _offered = DateTime(0);
  bool _watching = false;
  String _target = 'peer';
  final _url = TextEditingController(text: 'https://m.youtube.com');
  String _status = 'Play a video, then tap Capture.';
  bool _capturing = false;
  bool _floating = false;
  bool _hidden = false;
  bool _muted = false;
  Size _pageSize = Size.zero;
  final _browserKey = GlobalKey(); // keeps the page when the layout changes
  bool _showReceived = true;
  int _maxMbps = 8;
  String _codec = 'H264';
  String _mode = 'encode';
  String _quality = 'hd720';

  @override
  void initState() {
    super.initState();
    _loadIds();
    _channel.setMethodCallHandler((call) async {
      if (!mounted) return;
      if (call.method == 'url') {
        _url.text = call.arguments as String;
      } else if (call.method == 'pip') {
        setState(() => _floating = call.arguments as bool);
      } else if (call.method == 'message') {
        _onMessage(
          jsonDecode(call.arguments as String) as Map<String, dynamic>,
        );
      }
    });
  }

  Future<void> _loadIds() async {
    final ids = await _channel.invokeMapMethod<String, String>('ids');
    if (!mounted) return;
    _myId.text = ids!['my']!;
    _peerId.text = ids['peer']!;
  }

  @override
  void dispose() {
    _myId.dispose();
    _peerId.dispose();
    _channel.setMethodCallHandler(null);
    _url.dispose();
    _viewer?.close();
    _peer?.close();
    super.dispose();
  }

  void _onMessage(Map<String, dynamic> m) {
    setState(() {
      if (m['type'] == 'error') {
        _status = m['message'] as String;
        if (_capturing) {
          _capturing = false;
          _command({'cmd': 'stop'});
          _viewer?.close();
          _closePeer();
        }
      } else if (m['type'] == 'signal') {
        _viewer?.add(jsonEncode(m['data']));
        if (_watcher != null) {
          _peer?.send({...m['data'] as Map, 'to': _watcher});
        }
      } else if (m['type'] == 'stats' && _capturing) {
        _watching = const ['connected', 'completed'].contains(m['ice']);
        _status =
            'Source:   ${m['source']}  ${m['playing'] ? 'playing' : 'paused'} at ${m['time']}s\n'
            '${m['remote'] ? 'Sent:    ' : 'Received:'} ${m['size']} @ ${m['fps']} fps, ${m['mbps']} Mbps\n'
            'Codec:    ${m['codec']}  audio: ${m['audio'] ? 'yes' : 'no'}\n'
            'To:       ${_peer != null
                ? _watcher == null
                      ? 'waiting for ${_peerId.text.trim()}'
                      : 'peer, ${m['ice']}'
                : '${m['remote'] ? 'desktop viewer' : 'this phone (no viewer running)'}, ${m['ice']}'}';
      }
    });
  }

  void _command(Map<String, Object> command) =>
      _channel.invokeMethod<void>('command', jsonEncode(command));

  Future<void> _connectViewer() async {
    if (_viewer != null) return;
    try {
      final socket = await WebSocket.connect(_viewerUrl)
          .timeout(const Duration(seconds: 2));
      _viewer = socket;
      socket.listen(
        (data) => _command({
          'cmd': 'signal',
          'data': jsonDecode(data as String) as Object,
        }),
        onDone: () => _viewer = null,
      );
    } on Exception {
      _viewer = null; // not running: test on this phone only
    }
  }

  Future<void> _openPeer() async {
    final my = _myId.text.trim(), other = _peerId.text.trim();
    await _channel.invokeMethod<void>('saveIds', {'my': my, 'peer': other});
    if (!mounted || !_capturing) return;
    _peer?.close();
    final peer = _peer = PeerLink(
      phoneId: my,
      viewerId: other,
      onMessage: _onPeerMessage,
      onConnected: () => _peer?.send({'type': 'started'}),
    );
    await peer.open();
  }

  void _onPeerMessage(Map<String, dynamic> m) {
    final from = m['from'] as String;
    if (m['type'] == 'ready') {
      // One person at a time: a second connection would double the upload.
      if (_watching && _watcher != null && from != _watcher) {
        _peer?.send({'type': 'busy', 'to': from});
        return;
      }
      final repeated =
          from == _watcher &&
          m['page'] == _watcherPage &&
          DateTime.now().difference(_offered).inSeconds < 8;
      if (repeated) return;
      _offered = DateTime.now();
      _watcher = from;
      _watcherPage = m['page'] as String?;
    } else if (from != _watcher) {
      return;
    }
    _command({'cmd': 'signal', 'data': m});
  }

  Future<void> _closePeer() async {
    final peer = _peer;
    _peer = null;
    _watcher = _watcherPage = null;
    _offered = DateTime(0);
    _watching = false;
    await peer?.send({'type': 'gone'});
    // Disconnecting at once could drop the message.
    await Future<void>.delayed(const Duration(milliseconds: 500));
    peer?.close();
  }

  Future<void> _toggleCapture() async {
    final start = !_capturing;
    if (start &&
        _target == 'peer' &&
        (_myId.text.trim().isEmpty || _peerId.text.trim().isEmpty)) {
      setState(() => _status = 'Enter My ID and Peer ID first.');
      return;
    }
    setState(() {
      _capturing = start;
      _status = start ? 'Starting...' : 'Stopped.';
    });
    if (!start) {
      _command({'cmd': 'stop'});
      await _viewer?.close(); // tells the viewer that the stream ended
      await _closePeer();
      return;
    }
    final online = _target == 'peer';
    if (online) {
      await _openPeer();
    } else {
      await _connectViewer();
    }
    if (!mounted || !_capturing) return;
    setState(() {
      if (online) {
        _status = 'Waiting for ${_peerId.text.trim()} to press Start.';
      }
      if (_viewer != null) {
        _status = 'Open http://localhost:8090 on the computer.';
      }
    });
    _command({
      'cmd': 'start',
      'maxMbps': _maxMbps,
      'codec': _codec,
      'mode': _mode,
      'quality': _quality,
      'remote': online || _viewer != null,
      'online': online,
    });
  }

  /// Settings are applied the next time capture starts.
  Widget _choice<T>(
    T value,
    Map<T, String> options,
    ValueChanged<T> onChanged,
  ) => DropdownButton<T>(
    value: value,
    items: [
      for (final o in options.entries)
        DropdownMenuItem(value: o.key, child: Text(o.value)),
    ],
    onChanged: _capturing ? null : (v) => setState(() => onChanged(v as T)),
  );

  Widget _idField(TextEditingController controller, String label) => TextField(
    controller: controller,
    enabled: !_capturing,
    autocorrect: false,
    inputFormatters: [LengthLimitingTextInputFormatter(32)],
    decoration: InputDecoration(labelText: label, isDense: true),
  );

  void _load(String text) {
    var url = text.trim();
    if (url.isEmpty) return;
    if (!url.contains('://')) url = 'https://$url';
    _channel.invokeMethod<void>('load', url);
  }

  /// While floating, the page keeps its normal size and only its picture is
  /// scaled down: YouTube keeps pausing a video in a page that is too small.
  Widget _browser() => LayoutBuilder(
    builder: (context, constraints) {
      if (!_floating) _pageSize = constraints.biggest;
      return SizedBox.expand(
        child: FittedBox(
          fit: BoxFit.fitWidth,
          alignment: Alignment.topCenter,
          clipBehavior: Clip.hardEdge,
          child: SizedBox.fromSize(
            size: _pageSize,
            child: const AndroidView(viewType: 'geckoview'),
          ),
        ),
      );
    },
  );

  @override
  Widget build(BuildContext context) {
    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop) _channel.invokeMethod<void>('back');
      },
      child: Scaffold(
        body: SafeArea(
          child: Column(
            children: [
              if (!_floating)
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 12),
                  child: TextField(
                    controller: _url,
                    keyboardType: TextInputType.url,
                    textInputAction: TextInputAction.go,
                    autocorrect: false,
                    onTap: () => _url.selection = TextSelection(
                      baseOffset: 0,
                      extentOffset: _url.text.length,
                    ),
                    onSubmitted: _load,
                  ),
                ),
              Expanded(key: _browserKey, child: _browser()),
              if (!_floating)
                Padding(
                  padding: const EdgeInsets.all(8),
                  child: Text(
                    _status,
                    style: const TextStyle(
                      fontFamily: 'monospace',
                      fontSize: 12,
                    ),
                  ),
                ),
              if (!_floating && _target == 'peer')
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 12),
                  child: Row(
                    spacing: 12,
                    children: [
                      Expanded(child: _idField(_myId, 'My ID')),
                      Expanded(child: _idField(_peerId, 'Peer ID')),
                    ],
                  ),
                ),
              if (!_floating)
                Wrap(
                  spacing: 16,
                  alignment: WrapAlignment.center,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    FilledButton(
                      onPressed: _toggleCapture,
                      child: Text(_capturing ? 'Stop' : 'Capture'),
                    ),
                    _choice(_target, const {
                      'peer': 'To peer',
                      'usb': 'To computer (USB)',
                    }, (v) => _target = v),
                    FilterChip(
                      label: const Text('Hide video'),
                      selected: _hidden,
                      onSelected: (v) {
                        setState(() => _hidden = v);
                        _command({'cmd': 'hide', 'value': v});
                      },
                    ),
                    FilterChip(
                      label: const Text('Mute phone'),
                      selected: _muted,
                      onSelected: (v) {
                        setState(() => _muted = v);
                        _command({'cmd': 'mute', 'value': v});
                      },
                    ),
                    FilterChip(
                      label: const Text('Show received'),
                      selected: _showReceived,
                      onSelected: (v) {
                        setState(() => _showReceived = v);
                        _command({'cmd': 'show', 'value': v});
                      },
                    ),
                    _choice(
                      _mode,
                      const {'encode': 'Re-encode', 'copy': 'Copy'},
                      (v) {
                        _mode = v;
                        _channel.invokeMethod<void>(
                          'mode',
                          v,
                        ); // reloads the page
                      },
                    ),
                    _choice(_quality, const {
                      'large': '480p',
                      'hd720': '720p',
                      'hd1080': '1080p',
                    }, (v) => _quality = v),
                    _choice(_codec, const {
                      'H264': 'H264',
                      'VP8': 'VP8',
                    }, (v) => _codec = v),
                    _choice(_maxMbps, {
                      for (final n in [1, 2, 4, 8, 15]) n: '$n Mbps',
                    }, (v) => _maxMbps = v),
                  ],
                ),
            ],
          ),
        ),
      ),
    );
  }
}
