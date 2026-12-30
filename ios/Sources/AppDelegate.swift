import UIKit
import WebKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    private var localServer: LocalWebServer?
    private var bridge: NativeBridge?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        application.isIdleTimerDisabled = true
        let bg = UIColor(red: 243.0/255.0, green: 250.0/255.0, blue: 248.0/255.0, alpha: 1.0)

        let server = LocalWebServer()
        let port = server.start()
        localServer = server

        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.preferences.javaScriptEnabled = true
        config.applicationNameForUserAgent = "CrossDropiOS"

        let bridgeInstance = NativeBridge()
        bridge = bridgeInstance
        config.userContentController.add(bridgeInstance, name: "cdBridge")
        config.userContentController.addUserScript(WKUserScript(
            source: "window.__CROSSDROP_IOS_NATIVE__ = true;",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))

        let wk = WKWebView(frame: .zero, configuration: config)
        wk.navigationDelegate = bridgeInstance
        wk.uiDelegate = bridgeInstance
        wk.scrollView.contentInsetAdjustmentBehavior = .never
        wk.backgroundColor = bg
        bridgeInstance.attach(webView: wk)

        let rootView = UIView(frame: UIScreen.main.bounds)
        rootView.backgroundColor = bg
        wk.translatesAutoresizingMaskIntoConstraints = false
        rootView.addSubview(wk)
        NSLayoutConstraint.activate([
            wk.topAnchor.constraint(equalTo: rootView.safeAreaLayoutGuide.topAnchor),
            wk.leadingAnchor.constraint(equalTo: rootView.safeAreaLayoutGuide.leadingAnchor),
            wk.trailingAnchor.constraint(equalTo: rootView.safeAreaLayoutGuide.trailingAnchor),
            wk.bottomAnchor.constraint(equalTo: rootView.safeAreaLayoutGuide.bottomAnchor)
        ])

        let vc = UIViewController()
        vc.view = rootView

        window = UIWindow(frame: UIScreen.main.bounds)
        window?.rootViewController = vc
        window?.backgroundColor = bg
        window?.makeKeyAndVisible()

        if port > 0 {
            let url = URL(string: "http://127.0.0.1:\(port)/index.html")!
            wk.load(URLRequest(url: url))
        }
        return true
    }

    func applicationWillTerminate(_ application: UIApplication) {
        bridge?.closeAll()
        localServer?.stop()
    }
}
