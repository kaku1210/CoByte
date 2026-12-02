import Social
import UIKit
import UniformTypeIdentifiers

/// Thin receive entry: stash text/URL/image into the App Group, then hand off to the main app.
final class ShareViewController: UIViewController {
    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        Task {
            await collect()
            openMainApp()
            extensionContext?.completeRequest(returningItems: nil)
        }
    }

    private func collect() async {
        let providers = (extensionContext?.inputItems as? [NSExtensionItem])?
            .flatMap { $0.attachments ?? [] } ?? []
        for provider in providers {
            if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
               let url = try? await provider.loadItem(forTypeIdentifier: UTType.url.identifier) as? URL {
                ShareInbox.append(SharedItem(kind: "url", value: url.absoluteString))
            } else if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier),
                      let text = try? await provider.loadItem(forTypeIdentifier: UTType.plainText.identifier) as? String {
                ShareInbox.append(SharedItem(kind: "text", value: text))
            } else if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier),
                      let url = try? await provider.loadItem(forTypeIdentifier: UTType.image.identifier) as? URL,
                      let container = FileManager.default.containerURL(
                        forSecurityApplicationGroupIdentifier: CoByteShared.appGroup) {
                let destination = container.appendingPathComponent(UUID().uuidString + "-" + url.lastPathComponent)
                if (try? FileManager.default.copyItem(at: url, to: destination)) != nil {
                    ShareInbox.append(SharedItem(kind: "image", value: destination.path))
                }
            }
        }
    }

    /// Extensions cannot call UIApplication.open directly; walk the responder chain instead.
    private func openMainApp() {
        guard let url = URL(string: "\(CoByteShared.urlScheme)://open?view=share") else { return }
        var responder: UIResponder? = self
        while let current = responder {
            if let application = current as? UIApplication {
                application.open(url)
                return
            }
            responder = current.next
        }
    }
}
