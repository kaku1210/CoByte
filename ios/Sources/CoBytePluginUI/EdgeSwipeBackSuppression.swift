import SwiftUI

#if os(iOS) && canImport(UIKit)
import UIKit
#endif

public extension View {
    /// Temporarily disables the enclosing `UINavigationController.interactivePopGestureRecognizer` on iOS
    /// while `isSuppressed` is `true`, restoring its prior enabled state when toggled off or dismissed.
    /// Prevents horizontal scrolling in Diff, Terminal, Files, and Browser Preview from popping the chat view.
    func suppressEdgeSwipeBack(_ isSuppressed: Bool) -> some View {
        modifier(EdgeSwipeBackSuppressionModifier(isSuppressed: isSuppressed))
    }
}

private struct EdgeSwipeBackSuppressionModifier: ViewModifier {
    let isSuppressed: Bool

    func body(content: Content) -> some View {
        #if os(iOS) && canImport(UIKit)
        content.background(
            EdgeSwipeBackGuardRepresentable(isSuppressed: isSuppressed)
                .frame(width: 0, height: 0)
                .allowsHitTesting(false)
        )
        #else
        content
        #endif
    }
}

#if os(iOS) && canImport(UIKit)

private struct EdgeSwipeBackGuardRepresentable: UIViewControllerRepresentable {
    let isSuppressed: Bool

    func makeUIViewController(context: Context) -> EdgeSwipeBackGuardViewController {
        let controller = EdgeSwipeBackGuardViewController()
        controller.isSuppressed = isSuppressed
        return controller
    }

    func updateUIViewController(_ uiViewController: EdgeSwipeBackGuardViewController, context: Context) {
        uiViewController.isSuppressed = isSuppressed
        uiViewController.applySuppressionState()
    }

    static func dismantleUIViewController(_ uiViewController: EdgeSwipeBackGuardViewController, coordinator: ()) {
        uiViewController.restoreInteractivePopGesture()
    }
}

@MainActor
private final class EdgeSwipeBackGuardViewController: UIViewController {
    var isSuppressed: Bool = false

    private weak var trackedNavigationController: UINavigationController?
    private var priorInteractivePopEnabled: Bool?

    override func loadView() {
        let passthrough = UIView(frame: .zero)
        passthrough.isHidden = true
        passthrough.isUserInteractionEnabled = false
        self.view = passthrough
    }

    override func didMove(toParent parent: UIViewController?) {
        super.didMove(toParent: parent)
        applySuppressionState()
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        applySuppressionState()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        applySuppressionState()
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        restoreInteractivePopGesture()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        restoreInteractivePopGesture()
    }

    func applySuppressionState() {
        guard isSuppressed else {
            restoreInteractivePopGesture()
            return
        }

        guard let navController = findEnclosingNavigationController(),
              let popGesture = navController.interactivePopGestureRecognizer
        else {
            return
        }

        if trackedNavigationController !== navController || priorInteractivePopEnabled == nil {
            restoreInteractivePopGesture()
            trackedNavigationController = navController
            priorInteractivePopEnabled = popGesture.isEnabled
        }

        if popGesture.isEnabled {
            popGesture.isEnabled = false
        }
    }

    func restoreInteractivePopGesture() {
        if let navController = trackedNavigationController,
           let priorEnabled = priorInteractivePopEnabled
        {
            navController.interactivePopGestureRecognizer?.isEnabled = priorEnabled
        }
        trackedNavigationController = nil
        priorInteractivePopEnabled = nil
    }

    private func findEnclosingNavigationController() -> UINavigationController? {
        if let nav = self.navigationController {
            return nav
        }
        var current = self.parent
        while let vc = current {
            if let nav = vc as? UINavigationController {
                return nav
            }
            if let nav = vc.navigationController {
                return nav
            }
            current = vc.parent
        }
        return nil
    }
}

#endif
