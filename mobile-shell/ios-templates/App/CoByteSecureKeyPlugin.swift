import Capacitor
import Foundation
import LocalAuthentication
import Security

/// Device PoP identity: P-256 key in the Secure Enclave (Keychain fallback on the simulator).
@objc(CoByteSecureKeyPlugin)
public class CoByteSecureKeyPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "CoByteSecureKeyPlugin"
    public let jsName = "CoByteSecureKey"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "ensureKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sign", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "deleteKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "authenticate", returnType: CAPPluginReturnPromise),
    ]

    private func tag(_ alias: String) -> Data { Data(alias.utf8) }

    private func loadKey(_ alias: String, context: LAContext? = nil) -> SecKey? {
        var query: [String: Any] = [
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: tag(alias),
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecReturnRef as String: true,
        ]
        if let context { query[kSecUseAuthenticationContext as String] = context }
        var item: CFTypeRef?
        return SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess ? (item as! SecKey?) : nil
    }

    private func createKey(_ alias: String) throws -> (SecKey, Bool) {
        var hardware = true
        func attributes(secureEnclave: Bool) throws -> [String: Any] {
            var error: Unmanaged<CFError>?
            guard let access = SecAccessControlCreateWithFlags(
                nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, .privateKeyUsage, &error) else {
                throw error!.takeRetainedValue() as Error
            }
            var privateAttrs: [String: Any] = [
                kSecAttrIsPermanent as String: true,
                kSecAttrApplicationTag as String: tag(alias),
            ]
            if secureEnclave { privateAttrs[kSecAttrAccessControl as String] = access }
            var attrs: [String: Any] = [
                kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
                kSecAttrKeySizeInBits as String: 256,
                kSecPrivateKeyAttrs as String: privateAttrs,
            ]
            if secureEnclave { attrs[kSecAttrTokenID as String] = kSecAttrTokenIDSecureEnclave }
            return attrs
        }
        var error: Unmanaged<CFError>?
        if let key = SecKeyCreateRandomKey(try attributes(secureEnclave: true) as CFDictionary, &error) {
            return (key, hardware)
        }
        hardware = false // Simulator and devices without a Secure Enclave
        guard let key = SecKeyCreateRandomKey(try attributes(secureEnclave: false) as CFDictionary, &error) else {
            throw error!.takeRetainedValue() as Error
        }
        return (key, hardware)
    }

    @objc func ensureKey(_ call: CAPPluginCall) {
        guard let alias = call.getString("alias") else { return call.reject("alias is required") }
        do {
            let existing = loadKey(alias)
            let (key, hardware) = try existing.map { ($0, Self.isSecureEnclave($0)) } ?? createKey(alias)
            guard let publicKey = SecKeyCopyPublicKey(key),
                  let raw = SecKeyCopyExternalRepresentation(publicKey, nil) as Data? else {
                return call.reject("Unable to export public key")
            }
            // Prefix the uncompressed EC point with the fixed P-256 SubjectPublicKeyInfo header.
            let spkiHeader: [UInt8] = [
                0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x02, 0x01,
                0x06, 0x08, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
            ]
            call.resolve([
                "publicKeySpki": (Data(spkiHeader) + raw).base64EncodedString(),
                "hardwareBacked": hardware,
            ])
        } catch {
            call.reject("Key creation failed: \(error.localizedDescription)")
        }
    }

    private static func isSecureEnclave(_ key: SecKey) -> Bool {
        guard let attrs = SecKeyCopyAttributes(key) as? [String: Any] else { return false }
        return (attrs[kSecAttrTokenID as String] as? String) == (kSecAttrTokenIDSecureEnclave as String)
    }

    @objc func sign(_ call: CAPPluginCall) {
        guard let alias = call.getString("alias"),
              let payloadB64 = call.getString("payload"),
              let payload = Data(base64Encoded: payloadB64) else {
            return call.reject("alias and base64 payload are required")
        }
        let requireBiometric = call.getBool("requireBiometric") ?? false
        let perform = { [self] in
            guard let key = loadKey(alias) else { return call.reject("Device key not found") }
            var error: Unmanaged<CFError>?
            guard let signature = SecKeyCreateSignature(
                key, .ecdsaSignatureMessageX962SHA256, payload as CFData, &error) as Data? else {
                return call.reject("Signing failed: \(error!.takeRetainedValue().localizedDescription)")
            }
            // X9.62 DER is returned as is; the host verifier accepts DER ECDSA signatures.
            call.resolve(["signature": signature.base64EncodedString()])
        }
        guard requireBiometric else { return perform() }
        evaluate(reason: "Confirm to sign this request") { result in
            result == "granted" ? perform() : call.reject("Biometric authentication \(result)")
        }
    }

    @objc func deleteKey(_ call: CAPPluginCall) {
        guard let alias = call.getString("alias") else { return call.reject("alias is required") }
        let query: [String: Any] = [
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: tag(alias),
        ]
        SecItemDelete(query as CFDictionary)
        call.resolve()
    }

    @objc func authenticate(_ call: CAPPluginCall) {
        evaluate(reason: call.getString("reason") ?? "Unlock CoByte") { call.resolve(["result": $0]) }
    }

    private func evaluate(reason: String, completion: @escaping (String) -> Void) {
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            return completion("unavailable")
        }
        context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { ok, _ in
            DispatchQueue.main.async { completion(ok ? "granted" : "denied") }
        }
    }
}
