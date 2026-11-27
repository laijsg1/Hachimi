import UIKit
import Capacitor
import Security
import UserNotifications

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

    override func capacitorDidLoad() {
        let plugin = HachimiKeychain()
        plugin.launchResponse = launchResponse
        launchResponse = nil
        bridge?.registerPluginInstance(plugin)
    }
}

@objc(HachimiKeychain)
class HachimiKeychain: CAPPlugin, CAPBridgedPlugin {
    let identifier = "HachimiKeychain"
    let jsName = "HachimiKeychain"
    let pluginMethods = [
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
            kSecAttrService as String: Bundle.main.bundleIdentifier ?? "local.hachimi",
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
            call.reject("无法读取 Keychain")
        }
    }

    @objc func writeBearer(_ call: CAPPluginCall) {
        write(call, account: "gateway")
    }

    @objc func writeRemoteProfile(_ call: CAPPluginCall) {
        write(call, account: "remote_profile")
    }

    private func write(_ call: CAPPluginCall, account: String) {
        guard let value = call.getString("value") else { return call.reject("凭据字段无效") }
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
        else { call.reject("无法保存 Keychain 凭据") }
    }

    @objc func takeLaunchNotification(_ call: CAPPluginCall) {
        let response = launchResponse
        launchResponse = nil
        guard let response, response.actionIdentifier == UNNotificationDefaultActionIdentifier else {
            return call.resolve()
        }
        let request = response.notification.request
        let data = JSTypes.coerceDictionaryToJSObject(request.content.userInfo) ?? [:]
        call.resolve(["actionId": "tap", "notification": ["id": request.identifier, "data": data]])
    }
}
