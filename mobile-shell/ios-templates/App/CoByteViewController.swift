import Capacitor
import CryptoKit
import Foundation
import UIKit

/// Static-bundle lock: verifies the shipped `public/` assets against asset-manifest.json before
/// the web view loads, and pins the manifest's rootDigest against Info.plist.
enum AssetIntegrity {
    private struct Entry: Decodable { let path: String; let sha256: String }
    private struct Manifest: Decodable { let files: [Entry]; let rootDigest: String }

    static func verify(publicDirectory: URL) -> String? {
        guard let pinned = Bundle.main.object(forInfoDictionaryKey: "CoByteAssetRootDigest") as? String,
              !pinned.isEmpty, pinned != "UNPINNED" else {
            return "Asset root digest is not pinned in Info.plist."
        }
        guard let data = try? Data(contentsOf: publicDirectory.appendingPathComponent("asset-manifest.json")),
              let manifest = try? JSONDecoder().decode(Manifest.self, from: data) else {
            return "asset-manifest.json is missing or unreadable."
        }
        let canonical = manifest.files.map { "\($0.path)\u{0}\($0.sha256)\n" }.joined()
        let digest = SHA256.hash(data: Data(canonical.utf8)).map { String(format: "%02x", $0) }.joined()
        guard digest == manifest.rootDigest, digest == pinned else {
            return "Manifest digest does not match the pinned root digest."
        }
        for entry in manifest.files {
            guard let bytes = try? Data(contentsOf: publicDirectory.appendingPathComponent(entry.path)) else {
                return "Missing asset: \(entry.path)"
            }
            let hash = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
            if hash != entry.sha256 { return "Modified asset: \(entry.path)" }
        }
        return nil
    }
}

/// Registers the CoByte plugins and refuses to start the web layer if the bundle was altered.
final class CoByteViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(CoByteSecureKeyPlugin())
        bridge?.registerPluginInstance(CoByteNotificationsPlugin())
        bridge?.registerPluginInstance(CoByteSurfacePlugin())
    }

    override func viewDidLoad() {
        let publicDirectory = Bundle.main.bundleURL.appendingPathComponent("public")
        if let failure = AssetIntegrity.verify(publicDirectory: publicDirectory) {
            showIntegrityFailure(failure)
            return
        }
        super.viewDidLoad()
    }

    private func showIntegrityFailure(_ message: String) {
        view.backgroundColor = .systemBackground
        let label = UILabel()
        label.numberOfLines = 0
        label.textAlignment = .center
        label.text = "CoByte bundle integrity check failed.\n\(message)\nReinstall the app."
        label.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(label)
        NSLayoutConstraint.activate([
            label.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            label.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 24),
            label.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -24),
        ])
    }
}
