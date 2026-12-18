package com.example.gecko_share_test

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Intent
import android.os.IBinder

/** Keeps the process alive so the capture continues behind other apps. */
class StreamService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel("stream", "Streaming", NotificationManager.IMPORTANCE_LOW)
        )
        startForeground(
            1,
            Notification.Builder(this, "stream")
                .setSmallIcon(android.R.drawable.ic_media_play)
                .setContentTitle("Streaming video")
                .build(),
        )
        return START_NOT_STICKY
    }
}
