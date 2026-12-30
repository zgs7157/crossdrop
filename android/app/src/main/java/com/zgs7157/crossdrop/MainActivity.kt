package com.zgs7157.crossdrop

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowInsets
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast

class MainActivity : Activity() {
    private lateinit var webView: WebView
    private lateinit var localServer: LocalWebServer
    private lateinit var bridge: NativeBridge
    private var keepAwakeActive = false

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = Color.parseColor("#F3FAF8")
        window.navigationBarColor = Color.parseColor("#F3FAF8")
        window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR

        val root = FrameLayout(this)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            root.setOnApplyWindowInsetsListener { v, insets ->
                val top = insets.getInsets(WindowInsets.Type.statusBars()).top
                v.setPadding(0, top, 0, 0)
                insets
            }
        }

        webView = WebView(this)
        val ws: WebSettings = webView.settings
        ws.javaScriptEnabled = true
        ws.domStorageEnabled = true
        ws.databaseEnabled = true
        ws.allowFileAccess = false
        ws.allowContentAccess = true
        ws.mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        ws.useWideViewPort = true
        ws.loadWithOverviewMode = true
        ws.userAgentString = ws.userAgentString + " CrossDropAndroid"

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val uri = request.url
                val host = uri.host ?: ""
                if (host == "127.0.0.1" || host == "localhost") return false
                val scheme = uri.scheme ?: ""
                if (scheme == "http" || scheme == "https") {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    } catch (_: Exception) {
                        toast("没有可打开该链接的浏览器")
                    }
                    return true
                }
                return false
            }
        }
        webView.webChromeClient = WebChromeClient()

        localServer = LocalWebServer(applicationContext)
        localServer.start()
        bridge = NativeBridge(this, webView)
        webView.addJavascriptInterface(bridge, "CDNativeAndroid")

        root.addView(webView, FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.MATCH_PARENT
        ))
        setContentView(root)

        if (Build.VERSION.SDK_INT >= 33) {
            try {
                requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 4201)
            } catch (_: Exception) {}
        }

        webView.loadUrl("http://127.0.0.1:${localServer.port}/index.html")
    }

    fun setKeepAwake(active: Boolean) {
        runOnUiThread {
            keepAwakeActive = active
            webView.keepScreenOn = active
            try {
                TransferKeepAliveService.setRunning(this, active)
            } catch (_: Exception) {}
        }
    }

    fun toast(message: String) {
        runOnUiThread {
            Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
        }
    }

    fun openExternalFile(contentUriString: String) {
        runOnUiThread {
            try {
                val uri = Uri.parse(contentUriString)
                val type = contentResolver.getType(uri) ?: "*/*"
                val view = Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(uri, type)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                try {
                    startActivity(view)
                } catch (_: ActivityNotFoundException) {
                    val send = Intent(Intent.ACTION_SEND).apply {
                        putExtra(Intent.EXTRA_STREAM, uri)
                        this.type = type
                        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    }
                    startActivity(Intent.createChooser(send, "打开或分享文件"))
                }
            } catch (e: Exception) {
                toast("文件已保存到接收目录，可用系统「文件」应用查看")
            }
        }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        bridge.onActivityResult(requestCode, resultCode, data)
    }

    override fun onPause() {
        // 故意不调用 webView.onPause()：切到后台/锁屏时保持 WebRTC DataChannel 继续传输
        super.onPause()
    }

    override fun onResume() {
        super.onResume()
        try { webView.onResume() } catch (_: Exception) {}
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        // 返回键退到后台而不是销毁会话，防止误触中断大文件传输
        moveTaskToBack(true)
    }

    override fun onDestroy() {
        if (isFinishing) {
            setKeepAwake(false)
            bridge.closeAll()
            try { localServer.stop() } catch (_: Exception) {}
            try { webView.destroy() } catch (_: Exception) {}
        }
        super.onDestroy()
    }
}
