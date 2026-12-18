import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:cryptography/cryptography.dart';
import 'package:mqtt_client/mqtt_client.dart';
import 'package:mqtt_client/mqtt_server_client.dart';

/// Exchanges connection setup messages with watch.html through public MQTT
/// servers. The video itself does not pass through them.
///
/// Anyone can read those servers, so messages are encrypted with a key made from
/// the two IDs: both sides must have entered the same ones. All servers are used at once, because the two sides may
/// not be able to reach the same ones.
class PeerLink {
  PeerLink({
    required String phoneId,
    required String viewerId,
    required this.onMessage,
    required this.onConnected,
  }) : _code = jsonEncode([phoneId.toUpperCase(), viewerId.toUpperCase()]);

  // Keep the same as in watch.html.
  static const _servers = [
    (host: 'demo.tbmq.io', port: 443, user: 'demo'),
    (host: 'broker.connectmq.com', port: 8084, user: null),
    (host: 'broker.hivemq.com', port: 8884, user: null),
    (host: 'broker.emqx.io', port: 8084, user: null),
  ];

  final String _code;
  final void Function(Map<String, dynamic> message) onMessage;
  final void Function() onConnected;

  final _clients = <MqttServerClient>{};
  final _seen = <String>{};
  final _random = Random.secure();
  final _cipher = AesGcm.with256bits();
  late final SecretKey _key;
  late final String _topic;
  bool _closed = false;

  Future<void> open() async {
    Future<List<int>> hash(String text) async =>
        (await Sha256().hash(utf8.encode(text))).bytes;
    _key = SecretKey(await hash('key:$_code'));
    _topic = 'phone-video/${_hex((await hash('topic:$_code')).take(16))}';
    for (final server in _servers) {
      unawaited(_stayConnected(server));
    }
  }

  void close() {
    _closed = true;
    for (final client in _clients.toList()) {
      client.disconnect();
    }
  }

  Future<void> send(Map<String, Object?> message) async {
    final box = await _cipher.encrypt(
      utf8.encode(jsonEncode({...message, 'id': _randomHex(8)})),
      secretKey: _key,
    );
    final payload = MqttClientPayloadBuilder()
      ..addString(base64Encode(box.concatenation()));
    for (final client in _clients.toList()) {
      try {
        client.publishMessage(
          '$_topic/viewer',
          MqttQos.atMostOnce,
          payload.payload!,
        );
      } on Exception {
        // Just disconnected; the other servers still deliver it.
      }
    }
  }

  Future<void> _stayConnected(
    ({String host, int port, String? user}) server,
  ) async {
    while (!_closed) {
      final lost = Completer<void>();
      final client =
          MqttServerClient.withPort(
              'wss://${server.host}/mqtt',
              'phone-${_randomHex(6)}',
              server.port,
            )
            ..useWebSocket = true
            ..websocketProtocols = ['mqtt']
            ..keepAlivePeriod = 30
            ..connectTimeoutPeriod = 8000
            ..logging(on: false)
            ..onDisconnected = () {
              if (!lost.isCompleted) lost.complete();
            };
      try {
        await client.connect(server.user, server.user == null ? null : '');
        if (_closed) return client.disconnect();
        client.updates!.listen((events) {
          for (final event in events) {
            unawaited(_receive(event.payload as MqttPublishMessage));
          }
        });
        client.subscribe('$_topic/phone', MqttQos.atMostOnce);
        _clients.add(client);
        onConnected();
        await lost.future;
      } on Exception {
        client.disconnect();
      }
      _clients.remove(client);
      if (!_closed) await Future<void>.delayed(const Duration(seconds: 10));
    }
  }

  Future<void> _receive(MqttPublishMessage event) async {
    final Map<String, dynamic> message;
    try {
      final box = SecretBox.fromConcatenation(
        base64Decode(utf8.decode(event.payload.message)),
        nonceLength: 12,
        macLength: 16,
      );
      message = jsonDecode(
        utf8.decode(await _cipher.decrypt(box, secretKey: _key)),
      ) as Map<String, dynamic>;
    } on Object {
      return; // not from someone who knows both IDs
    }
    if (_closed || !_seen.add(message['id'] as String)) return;
    onMessage(message);
  }

  String _randomHex(int bytes) =>
      _hex(List.generate(bytes, (_) => _random.nextInt(256)));

  static String _hex(Iterable<int> bytes) =>
      bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();
}
