package com.opensquadron.app.feature.dapps

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.net.Uri
import android.net.http.SslError
import android.os.Message
import android.view.View
import android.view.ViewGroup
import android.webkit.*
import androidx.compose.runtime.*
import androidx.webkit.ProfileStore
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.ByteArrayInputStream
import java.net.InetAddress
import java.util.UUID

internal const val BRIDGE = "openSquadronNative"
private const val PROFILE_PREFIX = "osq-visit-"
private const val FORGET = "window.dispatchEvent(new Event('opensquadron:disconnect'))"
private val activeProfiles = mutableSetOf<String>()

internal fun browserSupported(supported: (String) -> Boolean): Boolean = listOf(
    WebViewFeature.WEB_MESSAGE_LISTENER,
    WebViewFeature.DOCUMENT_START_SCRIPT,
    WebViewFeature.MULTI_PROFILE,
).all(supported)

internal fun acceptsResource(
    url: String,
    top: Boolean,
    site: BrowserAddress,
    resolve: (String) -> List<InetAddress>,
): Boolean {
    val address = BrowserAddress.parse(url) ?: return false
    if (top && address.origin != site.origin) return false
    return runCatching {
        val addresses = resolve(address.host)
        addresses.isNotEmpty() && addresses.all(::publicAddress)
    }.getOrDefault(false)
}

/** One isolated WebView profile per visit. We never load the default browsing profile or call
 * getProfile, which would keep an in-memory reference and prevent profile deletion. */
internal class PrivateBrowser(val visit: BrowserVisit) {
    var view: WebView? by mutableStateOf(null)
        private set
    private val profile = "$PROFILE_PREFIX${UUID.randomUUID()}"
    private var store: ProfileStore? = null
    private var removeScript: (() -> Unit)? = null

    @SuppressLint("SetJavaScriptEnabled")
    @Suppress("DEPRECATION")
    fun open(context: Context) {
        try {
            enforce(browserSupported(WebViewFeature::isFeatureSupported), BrowserIssue.WebView)
            val js = context.assets.open("VaultWallet.js").bufferedReader().use { it.readText() }
            enforce(js.isNotBlank(), BrowserIssue.WebView)
            val profiles = ProfileStore.getInstance()
            store = profiles
            // Recover interrupted visits on the next launch. Never touch another app profile.
            profiles.allProfileNames.filter { it.startsWith(PROFILE_PREFIX) && it !in activeProfiles }
                .forEach { runCatching { profiles.deleteProfile(it) } }
            activeProfiles += profile
            val browser = WebView(context)
            view = browser
            WebViewCompat.setProfile(browser, profile)
            browser.isSaveEnabled = false
            browser.isSaveFromParentEnabled = false
            browser.importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
            browser.settings.apply {
                allowContentAccess = false
                allowFileAccess = false
                allowFileAccessFromFileURLs = false
                allowUniversalAccessFromFileURLs = false
                javaScriptCanOpenWindowsAutomatically = false
                setSupportMultipleWindows(true)
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                cacheMode = WebSettings.LOAD_NO_CACHE
                safeBrowsingEnabled = true
                setGeolocationEnabled(false)
                mediaPlaybackRequiresUserGesture = true
                saveFormData = false
                databaseEnabled = false
                domStorageEnabled = true
                javaScriptEnabled = true
            }
            browser.setDownloadListener { _, _, _, _, _ -> visit.inform(BrowserIssue.Permission) }
            browser.webChromeClient = RestrictedChrome(visit)
            browser.webViewClient = Navigation()
            val origins = setOf(visit.site.origin)
            WebViewCompat.addWebMessageListener(browser, BRIDGE, origins) { sender, message, origin, main, proxy ->
                if (sender !== view || message.type != WebMessageCompat.TYPE_STRING) {
                    runCatching { proxy.postMessage(SiteReply.issue(BrowserIssue.Wire)) }
                } else {
                    visit.receive(sender.url, origin.toString(), main, message.data) { body -> proxy.postMessage(body) }
                }
            }
            val script = WebViewCompat.addDocumentStartJavaScript(browser, js, origins)
            removeScript = { script.remove() }
            browser.loadUrl(visit.site.url)
        } catch (_: Exception) {
            visit.fail(BrowserIssue.WebView)
            disposeView()
        }
    }

    private inner class Navigation : WebViewClient() {
        override fun shouldOverrideUrlLoading(web: WebView, request: WebResourceRequest): Boolean {
            val destination = BrowserAddress.parse(request.url.toString())
            if (!request.isForMainFrame) return destination == null
            if (destination?.origin != visit.site.origin) {
                visit.inform(BrowserIssue.Navigation)
                return true
            }
            // A fragment transition may have no onPageStarted callback. History changes
            // and full-document callbacks each invalidate the previous grant.
            return visit.pending != null
        }

        override fun shouldInterceptRequest(web: WebView, request: WebResourceRequest): WebResourceResponse? {
            // WebView invokes this callback off the UI thread. Inspect subresources as well.
            if (acceptsResource(request.url.toString(), request.isForMainFrame, visit.site) {
                    InetAddress.getAllByName(it).toList()
                }
            ) return null
            if (request.isForMainFrame) web.post {
                if (web === view) visit.fail(BrowserIssue.Unavailable)
            }
            return WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", emptyMap(), ByteArrayInputStream(byteArrayOf()))
        }

        override fun onPageStarted(web: WebView, url: String?, favicon: Bitmap?) {
            if (web !== view) return
            visit.start(url)
            if (visit.blocked != null) web.stopLoading()
        }

        override fun onPageCommitVisible(web: WebView, url: String?) {
            if (web === view) visit.commit(web.url, url)
        }

        override fun onPageFinished(web: WebView, url: String?) {
            if (web !== view) return
            syncNavigation(web)
        }

        override fun doUpdateVisitedHistory(web: WebView, url: String?, isReload: Boolean) {
            if (web !== view) return
            if (visit.historyChanged(url) && visit.committed) {
                // A fixed, local event only. No page-controlled text enters evaluated code.
                web.evaluateJavascript(FORGET, null)
            }
            syncNavigation(web)
        }

        override fun onReceivedError(web: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (web === view && request.isForMainFrame) visit.fail(BrowserIssue.Unavailable)
        }

        override fun onReceivedHttpError(web: WebView, request: WebResourceRequest, error: WebResourceResponse) {
            if (web === view && request.isForMainFrame) visit.fail(BrowserIssue.Unavailable)
        }

        override fun onReceivedSslError(web: WebView, handler: SslErrorHandler, error: SslError) {
            handler.cancel()
            if (web === view) visit.fail(BrowserIssue.Unavailable)
        }

        override fun onReceivedHttpAuthRequest(web: WebView, handler: HttpAuthHandler, host: String?, realm: String?) =
            handler.cancel()

        override fun onReceivedClientCertRequest(web: WebView, request: ClientCertRequest) = request.cancel()

        override fun onRenderProcessGone(web: WebView, detail: RenderProcessGoneDetail): Boolean {
            if (web === view) {
                visit.fail(BrowserIssue.Unavailable)
                disposeView(crashed = true)
            }
            return true
        }
    }

    private fun syncNavigation(web: WebView) {
        visit.back = web.canGoBack()
        visit.forward = web.canGoForward()
    }

    fun back() {
        val web = view ?: return
        if (visit.pending == null && web.canGoBack()) {
            web.goBack()
        }
    }

    fun forward() {
        val web = view ?: return
        if (visit.pending == null && web.canGoForward()) {
            web.goForward()
        }
    }

    fun reload() {
        val web = view ?: return
        if (visit.pending != null) return
        visit.start(visit.site.url)
        web.reload()
    }

    fun close() {
        visit.close()
        disposeView()
    }

    private fun disposeView(crashed: Boolean = false) {
        val web = view
        view = null
        if (web != null) {
            if (!crashed) {
                runCatching { web.stopLoading() }
                runCatching { removeScript?.invoke() }
                runCatching { WebViewCompat.removeWebMessageListener(web, BRIDGE) }
                runCatching { web.clearHistory() }
            }
            runCatching { (web.parent as? ViewGroup)?.removeView(web) }
            runCatching { web.destroy() }
        }
        removeScript = null
        activeProfiles -= profile
        runCatching { store?.deleteProfile(profile) }
        store = null
    }
}

private class RestrictedChrome(private val visit: BrowserVisit) : WebChromeClient() {
    override fun onPermissionRequest(request: PermissionRequest) {
        request.deny()
        visit.inform(BrowserIssue.Permission)
    }

    override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) =
        callback.invoke(origin, false, false)

    override fun onCreateWindow(view: WebView, dialog: Boolean, gesture: Boolean, result: Message): Boolean {
        visit.inform(BrowserIssue.Permission)
        return false
    }

    override fun onShowFileChooser(
        view: WebView,
        files: android.webkit.ValueCallback<Array<Uri>>,
        params: FileChooserParams,
    ): Boolean {
        files.onReceiveValue(null)
        visit.inform(BrowserIssue.Permission)
        return true
    }

    override fun onJsAlert(view: WebView, url: String?, message: String?, result: JsResult): Boolean {
        result.cancel()
        return true
    }

    override fun onJsConfirm(view: WebView, url: String?, message: String?, result: JsResult): Boolean {
        result.cancel()
        return true
    }

    override fun onJsPrompt(
        view: WebView, url: String?, message: String?, defaultValue: String?, result: JsPromptResult,
    ): Boolean {
        result.cancel()
        return true
    }
}
