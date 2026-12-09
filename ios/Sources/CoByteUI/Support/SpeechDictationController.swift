import CoByteCore
import Combine
import Foundation
#if canImport(Speech) && canImport(AVFoundation) && os(iOS)
import AVFoundation
import Speech
#endif

/// Native speech-to-text dictation controller for the Super Composer.
/// Uses Apple `Speech` + `AVAudioEngine` on iOS 17+ and degrades gracefully on macOS.
@MainActor
public final class SpeechDictationController: ObservableObject {
    @Published public private(set) var isRecording = false
    @Published public private(set) var liveTranscript = ""
    @Published public private(set) var errorMessage: String?

    public var isSupported: Bool {
        #if canImport(Speech) && canImport(AVFoundation) && os(iOS)
        return true
        #else
        return false
        #endif
    }

    #if canImport(Speech) && canImport(AVFoundation) && os(iOS)
    private let audioEngine = AVAudioEngine()
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var speechRecognizer: SFSpeechRecognizer?
    private var onTranscriptUpdate: ((String) -> Void)?
    #endif

    public init() {}

    public func toggle(onTranscript: @escaping (String) -> Void) {
        if isRecording {
            stop()
        } else {
            Task { @MainActor in
                await start(onTranscript: onTranscript)
            }
        }
    }

    public func start(onTranscript: @escaping (String) -> Void) async {
        errorMessage = nil
        #if canImport(Speech) && canImport(AVFoundation) && os(iOS)
        let preferredLocale = Locale(identifier: AppLanguagePreferences.shared.resolvedLocale.speechLocaleIdentifier)
        guard let recognizer = SFSpeechRecognizer(locale: preferredLocale) ?? SFSpeechRecognizer(),
              recognizer.isAvailable
        else {
            errorMessage = L10n.tr(
                "Speech recognition is currently unavailable on this device.",
                zh: "此设备当前无法使用语音识别。"
            )
            CoByteHaptics.warning()
            return
        }

        let authStatus = await requestSpeechAuthorization()
        guard authStatus == .authorized else {
            errorMessage = L10n.tr(
                "Enable Speech Recognition in iOS Settings to dictate messages.",
                zh: "请在 iOS 设置中开启「语音识别」权限以使用语音输入。"
            )
            CoByteHaptics.warning()
            return
        }

        let micGranted = await requestMicrophonePermission()
        guard micGranted else {
            errorMessage = L10n.tr(
                "Enable Microphone access in iOS Settings to dictate messages.",
                zh: "请在 iOS 设置中开启「麦克风」权限以使用语音输入。"
            )
            CoByteHaptics.warning()
            return
        }

        stop()
        self.speechRecognizer = recognizer
        self.onTranscriptUpdate = onTranscript

        do {
            let audioSession = AVAudioSession.sharedInstance()
            try audioSession.setCategory(.record, mode: .measurement, options: [.duckOthers])
            try audioSession.setActive(true, options: [.notifyOthersOnDeactivation])

            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = true
            self.recognitionRequest = request

            let inputNode = audioEngine.inputNode
            let recordingFormat = inputNode.outputFormat(forBus: 0)
            inputNode.removeTap(onBus: 0)
            inputNode.installTap(onBus: 0, bufferSize: 1024, format: recordingFormat) { [weak request] buffer, _ in
                request?.append(buffer)
            }

            audioEngine.prepare()
            try audioEngine.start()
            isRecording = true
            liveTranscript = ""
            CoByteHaptics.lightImpact()

            recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
                let formatted = result?.bestTranscription.formattedString
                let isFinal = result?.isFinal ?? false
                let errText = error?.localizedDescription
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    if let formatted {
                        self.liveTranscript = formatted
                        self.onTranscriptUpdate?(formatted)
                    }
                    if isFinal || errText != nil {
                        if let errText, self.isRecording {
                            self.errorMessage = errText
                        }
                        self.stop()
                    }
                }
            }
        } catch {
            errorMessage = L10n.tr(
                "Could not start dictation: \(error.localizedDescription)",
                zh: "无法启动语音输入：\(error.localizedDescription)"
            )
            stop()
            CoByteHaptics.rigidError()
        }
        #else
        _ = onTranscript
        errorMessage = L10n.tr(
            "Voice dictation is available on iOS devices.",
            zh: "语音输入仅在 iOS 设备上可用。"
        )
        #endif
    }

    public func stop() {
        #if canImport(Speech) && canImport(AVFoundation) && os(iOS)
        if audioEngine.isRunning {
            audioEngine.stop()
        }
        audioEngine.inputNode.removeTap(onBus: 0)
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil
        speechRecognizer = nil
        onTranscriptUpdate = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
        #endif
        isRecording = false
    }

    #if canImport(Speech) && canImport(AVFoundation) && os(iOS)
    private func requestSpeechAuthorization() async -> SFSpeechRecognizerAuthorizationStatus {
        await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { status in
                continuation.resume(returning: status)
            }
        }
    }

    private func requestMicrophonePermission() async -> Bool {
        await withCheckedContinuation { continuation in
            AVAudioApplication.requestRecordPermission { granted in
                continuation.resume(returning: granted)
            }
        }
    }
    #endif
}
