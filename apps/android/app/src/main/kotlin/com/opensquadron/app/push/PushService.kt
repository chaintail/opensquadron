package com.opensquadron.app.push

/** Firebase can start the process without an Activity. Never assume a remembered wallet. */
class PushService : PushServiceBase() {
    override fun onPushToken(token: String) {
        MemberAlerts.get(this).tokenChanged(token)
    }

    override fun onPushData(messageId: String?, data: Map<String, String>, title: String?, body: String?) {
        val message = PushMessage.fromData(messageId, data, title, body) ?: return
        val alerts = MemberAlerts.get(this)
        PushNotifier(this).show(message, alerts.foreground, alerts.registrar.recipient())
    }
}
