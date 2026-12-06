import UIKit
import AVFoundation
import Capacitor
import Security
import UserNotifications
import WebKit

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        let controller = HachimiViewController()
        controller.launchResponse = connectionOptions.notificationResponse
        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = controller
        window?.makeKeyAndVisible()

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}

class HachimiViewController: CAPBridgeViewController {
    var launchResponse: UNNotificationResponse?
    private var downloads: HachimiDownloads?

    override func capacitorDidLoad() {
        let plugin = HachimiKeychain()
        plugin.launchResponse = launchResponse
        launchResponse = nil
        bridge?.registerPluginInstance(plugin)
        bridge?.registerPluginInstance(HachimiPairingScanner())
        bridge?.registerPluginInstance(HachimiBrowser())
        if let webView, let original = webView.navigationDelegate {
            let handler = HachimiDownloads(controller: self, original: original)
            downloads = handler
            webView.navigationDelegate = handler
        }
    }
}

@objc(HachimiKeychain)
class HachimiKeychain: CAPPlugin, CAPBridgedPlugin {
    let identifier = "HachimiKeychain"
    let jsName = "HachimiKeychain"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "readBearer", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "writeBearer", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readRemoteProfile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "writeRemoteProfile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "takeLaunchNotification", returnType: CAPPluginReturnPromise)
    ]
    var launchResponse: UNNotificationResponse?

    private func item(_ account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Bundle.main.bundleIdentifier ?? "com.hachimiagent.app",
            kSecAttrAccount as String: account
        ]
    }

    @objc func readBearer(_ call: CAPPluginCall) {
        read(call, account: "gateway")
    }

    @objc func readRemoteProfile(_ call: CAPPluginCall) {
        read(call, account: "remote_profile")
    }

    private func read(_ call: CAPPluginCall, account: String) {
        var query = item(account)
        query[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound {
            call.resolve(["value": NSNull()])
        } else if status == errSecSuccess, let data = result as? Data,
                  let value = String(data: data, encoding: .utf8) {
            call.resolve(["value": value])
        } else {
            call.reject(NSLocalizedString("error.keychain_read", comment: ""))
        }
    }

    @objc func writeBearer(_ call: CAPPluginCall) {
        write(call, account: "gateway")
    }

    @objc func writeRemoteProfile(_ call: CAPPluginCall) {
        write(call, account: "remote_profile")
    }

    private func write(_ call: CAPPluginCall, account: String) {
        guard let value = call.getString("value") else {
            return call.reject(NSLocalizedString("error.credential_invalid", comment: ""))
        }
        let query = item(account)
        var status: OSStatus
        if value.isEmpty {
            status = SecItemDelete(query as CFDictionary)
            if status == errSecItemNotFound { status = errSecSuccess }
        } else {
            let changes = [kSecValueData as String: Data(value.utf8)]
            status = SecItemUpdate(query as CFDictionary, changes as CFDictionary)
            if status == errSecItemNotFound {
                var newItem = query.merging(changes) { _, incoming in incoming }
                newItem[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
                status = SecItemAdd(newItem as CFDictionary, nil)
            }
        }
        if status == errSecSuccess { call.resolve() }
        else { call.reject(NSLocalizedString("error.keychain_save", comment: "")) }
    }

    @objc func takeLaunchNotification(_ call: CAPPluginCall) {
        let response = launchResponse
        launchResponse = nil
        guard let response, response.actionIdentifier == UNNotificationDefaultActionIdentifier else {
            return call.resolve()
        }
        let request = response.notification.request
        let info = request.content.userInfo
        let body = info["body"] as? [String: Any] ?? info["body"].flatMap { value -> [String: Any]? in
            guard let text = value as? String, let bytes = text.data(using: .utf8) else { return nil }
            return (try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any]
        }
        let fields = ["sessionId", "taskSessionId", "turnId", "permissionId", "runId", "url"]
        var route: [String: String] = [:]
        for key in fields {
            if let value = (body?[key] ?? info[key]) as? String {
                route[key] = value
            }
        }
        let data = ["body": route]
        call.resolve(["actionId": "tap", "notification": ["id": request.identifier, "data": data]])
    }
}

@objc(HachimiPairingScanner)
class HachimiPairingScanner: CAPPlugin, CAPBridgedPlugin {
    let identifier = "HachimiPairingScanner"
    let jsName = "HachimiPairingScanner"
    let pluginMethods: [CAPPluginMethod] = [CAPPluginMethod(name: "scanPairingCode", returnType: CAPPluginReturnPromise)]

    @objc func scanPairingCode(_ call: CAPPluginCall) {
        let cancelLabel = call.getString("cancelLabel")?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveCancelTitle = (cancelLabel?.isEmpty == false ? cancelLabel! : NSLocalizedString("scanner.cancel", comment: ""))
        AVCaptureDevice.requestAccess(for: .video) { granted in
            DispatchQueue.main.async {
                guard granted else { return call.reject(NSLocalizedString("error.camera_denied", comment: "")) }
                guard let host = self.bridge?.viewController, host.presentedViewController == nil,
                      let scanner = HachimiScannerController(cancelTitle: effectiveCancelTitle) else {
                    return call.reject(NSLocalizedString("error.scanner_open", comment: ""))
                }
                scanner.modalPresentationStyle = .fullScreen
                scanner.complete = { value in
                    if let value { call.resolve(["value": value]) }
                    else { call.resolve(["value": NSNull()]) }
                }
                host.present(scanner, animated: true)
            }
        }
    }
}

class HachimiScannerController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    private let capture = AVCaptureSession()
    private let queue = DispatchQueue(label: "com.hachimiagent.app.scanner")
    private let cancelTitle: String
    private var preview: AVCaptureVideoPreviewLayer?
    var complete: ((String?) -> Void)?

    init?(cancelTitle: String) {
        self.cancelTitle = cancelTitle
        super.init(nibName: nil, bundle: nil)
        guard let camera = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: camera), capture.canAddInput(input) else { return nil }
        capture.addInput(input)
        let output = AVCaptureMetadataOutput()
        guard capture.canAddOutput(output) else { return nil }
        capture.addOutput(output)
        guard output.availableMetadataObjectTypes.contains(.qr) else { return nil }
        output.setMetadataObjectsDelegate(self, queue: .main)
        output.metadataObjectTypes = [.qr]
    }

    required init?(coder: NSCoder) { return nil }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        let layer = AVCaptureVideoPreviewLayer(session: capture)
        layer.videoGravity = .resizeAspectFill
        view.layer.addSublayer(layer)
        preview = layer
        let close = UIButton(type: .system)
        close.setTitle(cancelTitle, for: .normal)
        close.backgroundColor = .systemBackground
        close.layer.cornerRadius = 12
        close.translatesAutoresizingMaskIntoConstraints = false
        close.addTarget(self, action: #selector(cancel), for: .touchUpInside)
        view.addSubview(close)
        NSLayoutConstraint.activate([
            close.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -20),
            close.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 12),
            close.widthAnchor.constraint(equalToConstant: 80),
            close.heightAnchor.constraint(equalToConstant: 44)
        ])
        queue.async { [capture] in capture.startRunning() }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        preview?.frame = view.bounds
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject],
                        from connection: AVCaptureConnection) {
        for case let code as AVMetadataMachineReadableCodeObject in metadataObjects {
            if let value = code.stringValue, value.hasPrefix("hachimi-pair-v1:") {
                finish(value)
                return
            }
        }
    }

    @objc private func cancel() { finish(nil) }

    private func finish(_ value: String?) {
        guard let callback = complete else { return }
        complete = nil
        queue.async { [capture] in capture.stopRunning() }
        dismiss(animated: true) { callback(value) }
    }
}

@objc(HachimiBrowser)
class HachimiBrowser: CAPPlugin, CAPBridgedPlugin {
    let identifier = "HachimiBrowser"
    let jsName = "HachimiBrowser"
    let pluginMethods: [CAPPluginMethod] = [CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise)]

    @objc func open(_ call: CAPPluginCall) {
        guard let value = call.getString("url"), let url = URL(string: value),
              let scheme = url.scheme, ["https", "http", "mailto"].contains(scheme) else {
            return call.reject(NSLocalizedString("error.external_url_invalid", comment: ""))
        }
        DispatchQueue.main.async {
            UIApplication.shared.open(url) { opened in
                if opened { call.resolve() }
                else { call.reject(NSLocalizedString("error.external_url_open", comment: "")) }
            }
        }
    }
}

class HachimiDownloads: NSObject, WKNavigationDelegate, WKDownloadDelegate {
    private weak var controller: UIViewController?
    private let original: WKNavigationDelegate
    private var destinations: [ObjectIdentifier: URL] = [:]
    private var ready: [URL] = []
    private var sharing = false

    init(controller: UIViewController, original: WKNavigationDelegate) {
        self.controller = controller
        self.original = original
    }

    override func responds(to selector: Selector!) -> Bool {
        super.responds(to: selector) || original.responds(to: selector)
    }

    override func forwardingTarget(for selector: Selector!) -> Any? {
        original.responds(to: selector) ? original : super.forwardingTarget(for: selector)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        if action.shouldPerformDownload && action.request.url?.scheme == "blob" {
            decisionHandler(.download)
        } else if original.webView?(webView, decidePolicyFor: action, decisionHandler: decisionHandler) == nil {
            decisionHandler(.allow)
        }
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                  completionHandler: @escaping @MainActor (URL?) -> Void) {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let name = (suggestedFilename as NSString).lastPathComponent
        let defaultFilename = NSLocalizedString("download.default_filename", comment: "")
        let path = directory.appendingPathComponent(["", ".", "..", "/"].contains(name) ? defaultFilename : name)
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
            destinations[ObjectIdentifier(download)] = path
            completionHandler(path)
        } catch {
            completionHandler(nil)
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let file = destinations.removeValue(forKey: ObjectIdentifier(download)) else { return }
        ready.append(file)
        shareNext()
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        if let file = destinations.removeValue(forKey: ObjectIdentifier(download)) {
            try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
        }
    }

    private func shareNext() {
        guard !sharing, !ready.isEmpty else { return }
        let file = ready.removeFirst()
        guard var presenter = controller, presenter.viewIfLoaded?.window != nil else {
            try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
            return
        }
        while let current = presenter.presentedViewController { presenter = current }
        let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
        sheet.popoverPresentationController?.sourceView = presenter.view
        sheet.popoverPresentationController?.sourceRect = presenter.view.bounds
        sharing = true
        sheet.completionWithItemsHandler = { [weak self] _, _, _, _ in
            try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
            DispatchQueue.main.async {
                self?.sharing = false
                self?.shareNext()
            }
        }
        presenter.present(sheet, animated: true)
    }
}
