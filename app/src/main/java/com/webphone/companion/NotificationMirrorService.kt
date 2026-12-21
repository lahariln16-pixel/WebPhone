package com.webphone.companion

import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import android.content.Intent
import android.os.Bundle

class NotificationMirrorService : NotificationListenerService() {
    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        val notification = sbn?.notification ?: return
        val extras: Bundle = notification.extras ?: return
        val title = extras.getCharSequence("android.title")?.toString().orEmpty().take(240)
        val text = (extras.getCharSequence("android.text") ?: extras.getCharSequence("android.bigText"))?.toString().orEmpty().take(1000)
        if (title.isBlank() && text.isBlank()) return
        sendBroadcast(Intent(ACTION_NOTIFICATION).setPackage(packageName)
            .putExtra(EXTRA_TITLE, title)
            .putExtra(EXTRA_TEXT, text)
            .putExtra(EXTRA_PACKAGE, sbn.packageName.orEmpty())
            .putExtra(EXTRA_POSTED_AT, sbn.postTime))
    }

    companion object {
        const val ACTION_NOTIFICATION = "com.webphone.companion.MIRROR_NOTIFICATION"
        const val EXTRA_TITLE = "title"
        const val EXTRA_TEXT = "text"
        const val EXTRA_PACKAGE = "package"
        const val EXTRA_POSTED_AT = "posted_at"
    }
}
