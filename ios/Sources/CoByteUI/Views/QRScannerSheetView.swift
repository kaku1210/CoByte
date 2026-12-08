import CoByteCore
import Foundation
import SwiftUI
#if canImport(AVFoundation) && canImport(UIKit) && os(iOS)
import AVFoundation
import UIKit
#endif

/// Full-screen QR scanner sheet recognizing `cobyte-relay://` and `https://...#code=` pairing links.
public struct QRScannerSheetView: View {
    public let onScannedLink: (String) -> Void
    public let onCancel: () -> Void

    @State private var torchEnabled = false
    @State private var statusHint = "Point your camera at the CoByte desktop pairing QR code."
    @State private var permissionDenied = false

    public init(
        onScannedLink: @escaping (String) -> Void,
        onCancel: @escaping () -> Void
    ) {
        self.onScannedLink = onScannedLink
        self.onCancel = onCancel
    }

    public var body: some View {
        NavigationStack {
            ZStack {
                #if canImport(AVFoundation) && canImport(UIKit) && os(iOS)
                if permissionDenied {
                    cameraPermissionFallback
                } else {
                    AVQRCameraRepresentable(
                        torchEnabled: $torchEnabled,
                        onCodeDetected: handleScannedPayload,
                        onPermissionDenied: {
                            permissionDenied = true
                        },
                        onCameraError: { message in
                            statusHint = message
                        }
                    )
                    .ignoresSafeArea()

                    scannerOverlay
                }
                #else
                macOSFallback
                #endif
            }
            .navigationTitle("Scan Pairing QR")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        onCancel()
                    }
                }
                #if canImport(AVFoundation) && canImport(UIKit) && os(iOS)
                if !permissionDenied {
                    ToolbarItem(placement: .primaryAction) {
                        Button {
                            torchEnabled.toggle()
                            CoByteHaptics.selection()
                        } label: {
                            Image(systemName: torchEnabled ? "flashlight.on.fill" : "flashlight.off.fill")
                        }
                        .accessibilityLabel(torchEnabled ? "Turn Off Torch" : "Turn On Torch")
                    }
                }
                #endif
            }
        }
    }

    private func handleScannedPayload(_ raw: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard Self.looksLikePairingLink(trimmed) else {
            statusHint = "QR detected, but it is not a CoByte pairing link."
            CoByteHaptics.warning()
            return
        }
        CoByteHaptics.success()
        onScannedLink(trimmed)
    }

    public static func looksLikePairingLink(_ value: String) -> Bool {
        if value.lowercased().hasPrefix("cobyte-relay://") {
            return true
        }
        if (try? RelayPairingLink.parse(value)) != nil {
            return true
        }
        return value.contains("#code=") || value.contains("&code=") || value.contains("?code=")
    }

    #if canImport(AVFoundation) && canImport(UIKit) && os(iOS)
    private var scannerOverlay: some View {
        VStack(spacing: 20) {
            Spacer()
            RoundedRectangle(cornerRadius: 24)
                .strokeBorder(Color.white.opacity(0.9), lineWidth: 3)
                .frame(width: 256, height: 256)
                .background(Color.black.opacity(0.08).clipShape(RoundedRectangle(cornerRadius: 24)))
                .shadow(color: Color.black.opacity(0.45), radius: 12)

            Text(statusHint)
                .font(.footnote.weight(.medium))
                .foregroundStyle(.white)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 20)
                .padding(.vertical, 10)
                .background(Color.black.opacity(0.72), in: Capsule())
                .padding(.horizontal, 24)

            Button {
                if let clip = CoByteClipboard.readString(), !clip.isEmpty {
                    handleScannedPayload(clip)
                } else {
                    statusHint = "Clipboard is empty."
                    CoByteHaptics.warning()
                }
            } label: {
                Label("Paste Link from Clipboard", systemImage: "doc.on.clipboard")
                    .font(.subheadline.weight(.semibold))
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .background(Color.white.opacity(0.18), in: Capsule())
                    .foregroundStyle(.white)
            }
            Spacer()
        }
    }

    private var cameraPermissionFallback: some View {
        VStack(spacing: 14) {
            Image(systemName: "camera.fill")
                .font(.largeTitle)
                .foregroundStyle(.secondary)
            Text("Camera Access Required")
                .font(.headline)
            Text("Allow Camera permission in iOS Settings to scan pairing QR codes, or paste the link directly.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 24)
            HStack(spacing: 12) {
                Button("Open Settings") {
                    if let url = URL(string: UIApplication.openSettingsURLString) {
                        UIApplication.shared.open(url)
                    }
                }
                .buttonStyle(.borderedProminent)

                Button("Paste Link") {
                    if let clip = CoByteClipboard.readString(), !clip.isEmpty {
                        handleScannedPayload(clip)
                    }
                }
                .buttonStyle(.bordered)
            }
        }
        .padding()
    }
    #else
    private var macOSFallback: some View {
        VStack(spacing: 14) {
            Image(systemName: "qrcode.viewfinder")
                .font(.system(size: 44))
                .foregroundStyle(.secondary)
            Text("QR Camera Scanning is Available on iPhone")
                .font(.headline)
            Text("Copy the pairing link from CoByte desktop and paste it to pair on macOS.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Button("Paste from Clipboard") {
                if let clip = CoByteClipboard.readString(), !clip.isEmpty {
                    handleScannedPayload(clip)
                }
            }
            .buttonStyle(.borderedProminent)
        }
        .padding(24)
    }
    #endif
}

#if canImport(AVFoundation) && canImport(UIKit) && os(iOS)
private struct AVQRCameraRepresentable: UIViewControllerRepresentable {
    @Binding var torchEnabled: Bool
    let onCodeDetected: (String) -> Void
    let onPermissionDenied: () -> Void
    let onCameraError: (String) -> Void

    func makeUIViewController(context: Context) -> QRCameraViewController {
        let controller = QRCameraViewController()
        controller.onCodeDetected = onCodeDetected
        controller.onPermissionDenied = onPermissionDenied
        controller.onCameraError = onCameraError
        return controller
    }

    func updateUIViewController(_ uiViewController: QRCameraViewController, context: Context) {
        uiViewController.setTorch(enabled: torchEnabled)
    }
}

private final class QRCameraViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onCodeDetected: ((String) -> Void)?
    var onPermissionDenied: (() -> Void)?
    var onCameraError: ((String) -> Void)?

    private let captureSession = AVCaptureSession()
    private let sessionQueue = DispatchQueue(label: "eat.didyou.cobyte.qr-scanner")
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var didEmitValidCode = false
    private var isConfigured = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        checkPermissionAndStart()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        setTorch(enabled: false)
        sessionQueue.async { [weak self] in
            if self?.captureSession.isRunning == true {
                self?.captureSession.stopRunning()
            }
        }
    }

    func setTorch(enabled: Bool) {
        sessionQueue.async {
            guard let device = AVCaptureDevice.default(for: .video), device.hasTorch else { return }
            do {
                try device.lockForConfiguration()
                device.torchMode = enabled ? .on : .off
                device.unlockForConfiguration()
            } catch {
                // Torch unavailable on simulator or thermal throttling.
            }
        }
    }

    private func checkPermissionAndStart() {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            configureAndStartSession()
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                DispatchQueue.main.async {
                    if granted {
                        self?.configureAndStartSession()
                    } else {
                        self?.onPermissionDenied?()
                    }
                }
            }
        case .denied, .restricted:
            DispatchQueue.main.async { [weak self] in
                self?.onPermissionDenied?()
            }
        @unknown default:
            DispatchQueue.main.async { [weak self] in
                self?.onPermissionDenied?()
            }
        }
    }

    private func configureAndStartSession() {
        sessionQueue.async { [weak self] in
            guard let self else { return }
            if !self.isConfigured {
                self.captureSession.beginConfiguration()
                guard let videoDevice = AVCaptureDevice.default(for: .video),
                      let videoInput = try? AVCaptureDeviceInput(device: videoDevice),
                      self.captureSession.canAddInput(videoInput)
                else {
                    self.captureSession.commitConfiguration()
                    DispatchQueue.main.async {
                        self.onCameraError?("Camera unavailable on this device. Paste the link below.")
                    }
                    return
                }
                self.captureSession.addInput(videoInput)

                let metadataOutput = AVCaptureMetadataOutput()
                guard self.captureSession.canAddOutput(metadataOutput) else {
                    self.captureSession.commitConfiguration()
                    DispatchQueue.main.async {
                        self.onCameraError?("Unable to initialize QR metadata scanner.")
                    }
                    return
                }
                self.captureSession.addOutput(metadataOutput)
                metadataOutput.setMetadataObjectsDelegate(self, queue: DispatchQueue.main)
                if metadataOutput.availableMetadataObjectTypes.contains(.qr) {
                    metadataOutput.metadataObjectTypes = [.qr]
                }
                self.captureSession.commitConfiguration()
                self.isConfigured = true

                DispatchQueue.main.async {
                    let layer = AVCaptureVideoPreviewLayer(session: self.captureSession)
                    layer.videoGravity = .resizeAspectFill
                    layer.frame = self.view.bounds
                    self.view.layer.insertSublayer(layer, at: 0)
                    self.previewLayer = layer
                }
            }
            if !self.captureSession.isRunning {
                self.captureSession.startRunning()
            }
        }
    }

    func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        guard !didEmitValidCode else { return }
        for object in metadataObjects {
            guard let readable = object as? AVMetadataMachineReadableCodeObject,
                  readable.type == .qr,
                  let value = readable.stringValue,
                  !value.isEmpty
            else {
                continue
            }
            if QRScannerSheetView.looksLikePairingLink(value) {
                didEmitValidCode = true
                sessionQueue.async { [weak self] in
                    self?.captureSession.stopRunning()
                }
                onCodeDetected?(value)
                return
            }
        }
    }
}
#endif
