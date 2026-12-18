// Desktop viewer for the stream sent by the phone.
//   adb reverse tcp:8090 tcp:8090
//   dart run tool/viewer.dart      then open http://localhost:8090
//
// Only the connection setup passes through here; video goes straight from the
// phone to the browser over Wi-Fi.
import 'dart:convert';
import 'dart:io';

Future<void> main() async {
  final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 8090);
  final files = {'/': 'viewer.html', '/sw.js': 'sw.js'};
  WebSocket? phone, viewer;
  // ignore_for_file: avoid_print
  print('Viewer: http://localhost:8090');

  await for (final request in server) {
    final path = request.uri.path;
    if (path == '/phone' || path == '/viewer') {
      // Browsers send an Origin; don't let other websites connect.
      final origin = request.headers.value('origin');
      if (origin != null && origin != 'http://localhost:8090') {
        request.response.statusCode = HttpStatus.forbidden;
        await request.response.close();
        continue;
      }
      final socket = await WebSocketTransformer.upgrade(request);
      final isPhone = path == '/phone';
      await (isPhone ? phone : viewer)?.close();
      isPhone ? phone = socket : viewer = socket;
      print('${isPhone ? 'Phone' : 'Viewer'} connected');
      if (!isPhone) phone?.add('{"type":"ready"}');
      socket.listen(
        (message) {
          final m = jsonDecode(message as String) as Map<String, dynamic>;
          if (m['type'] == 'stats') {
            print(
              '${DateTime.now().toIso8601String().substring(11, 19)} ${m['text']}',
            );
          } else {
            (isPhone ? viewer : phone)?.add(message);
          }
        },
        onDone: () {
          if (isPhone && phone == socket) {
            phone = null;
            viewer?.add('{"type":"gone"}');
          }
          if (!isPhone && viewer == socket) viewer = null;
          print('${isPhone ? 'Phone' : 'Viewer'} disconnected');
        },
      );
    } else if (files[path] case final name?) {
      request.response.headers.contentType = name.endsWith('.js')
          ? ContentType('text', 'javascript', charset: 'utf-8')
          : ContentType.html;
      request.response.headers.set('Cache-Control', 'no-store');
      await request.response.addStream(
        File.fromUri(Platform.script.resolve(name)).openRead(),
      );
      await request.response.close();
    } else {
      request.response.statusCode = HttpStatus.notFound;
      await request.response.close();
    }
  }
}
