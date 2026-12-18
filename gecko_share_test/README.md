# GeckoView capture test

Plays a web video (YouTube by default) in GeckoView on an Android phone, captures
the `<video>` with `mozCaptureStream()` and sends it over WebRTC to a computer.

Needs a 64-bit ARM phone with Android 8 or later, USB debugging on, and the phone
and computer on the same Wi-Fi. USB carries only the connection setup.

```sh
adb reverse tcp:8090 tcp:8090     # repeat after reconnecting the cable
dart run tool/viewer.dart         # then open http://localhost:8090
flutter run                       # in a second terminal
```

Play a video on the phone, then tap **Capture**. With **To computer (USB)** selected
and no viewer running, the app sends the stream to itself and shows the result under
the page.

## Watching over the internet

1. Put `watch.html`, `watch-sw.js` and `mqtt.min.js` from the folder above online
   over https.
2. In the app, choose **To peer** and enter **My ID** and **Peer ID**. The other person
   opens `watch.html` and enters the same two IDs the other way round. Both sides
   remember them. Pick IDs that are hard to guess: anyone who knows both can watch.
3. Play a video and tap **Capture**. The other person presses Start.

Public MQTT servers carry the setup messages, encrypted with a key made from the IDs.
The video goes directly between the two devices. If either network blocks direct
connections, add a relay (TURN server) to `ICE_SERVERS` in both `watch.html` and
`capture.js`. Copy sends the original quality, so the phone's upload must keep up
with it; use Re-encode on a slow connection.

## Details

The main parts are `android/app/src/main/assets/capture/capture.js` (capture and
WebRTC), `MainActivity.kt` (GeckoView and its settings) and `tool/` (viewer).

Two modes:

- **Re-encode** captures the decoded picture and compresses it again. It adapts to a
  weak connection, but the phone runs hot.
- **Copy** forwards the compressed data that the page's player receives. The viewer
  gets the original quality and loads ahead, and the phone stays cooler.

Copy also handles sites that play a plain file such as an MP4: the phone downloads it
in pieces and passes them on, with subtitles if the page has a standard text track.
The viewer shows `FILE` instead of `COPY`. The site must allow partial downloads.

If you switch to another app while capturing, Copy keeps streaming in the background.
Re-encode moves to a floating window; closing it makes the stream stutter or stop.

**Hide video** shows black instead of the video on the phone, and **Mute phone**
silences only this app. Neither affects the viewer.

DRM-protected videos cannot be captured.
