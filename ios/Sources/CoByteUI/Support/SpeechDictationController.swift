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
    @Published public private(set) var errorMessage: LocalizedBannerMessage?

    public var isSupported: Bool {
        #if canImport(Speech) && canImport(AVFoundation) && os(iOS)
        return true
        #else
        return false
        #endif
    }

    #if canImport(Speech) && canImport(AVFoundation) && os(iOS)
    private final class RecognitionRequestBox: @unchecked Sendable {
        private let lock = NSLock()
        private var currentRequest: SFSpeechAudioBufferRecognitionRequest?

        func set(_ request: SFSpeechAudioBufferRecognitionRequest?) {
            lock.lock()
            currentRequest = request
            lock.unlock()
        }

        func append(_ buffer: AVAudioPCMBuffer) {
            lock.lock()
            let request = currentRequest
            lock.unlock()
            request?.append(buffer)
        }
    }

    private let audioEngine = AVAudioEngine()
    private let requestBox = RecognitionRequestBox()
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var speechRecognizer: SFSpeechRecognizer?
    private var onTranscriptUpdate: ((String) -> Void)?
    private var transcriptAccumulator = DictationTranscriptAccumulator()
    private var isRestartingForLocaleChange = false
    private var taskGeneration: UInt64 = 0
    nonisolated(unsafe) private var languageObserver: NSObjectProtocol?
    #endif

    public init() {
        #if canImport(Speech) && canImport(AVFoundation) && os(iOS)
        languageObserver = NotificationCenter.default.addObserver(
            forName: .cobyteLanguageDidChange,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.handleLanguageDidChange()
            }
        }
        #endif
    }

    deinit {
        #if canImport(Speech) && canImport(AVFoundation) && os(iOS)
        if let languageObserver {
            NotificationCenter.default.removeObserver(languageObserver)
        }
        #endif
    }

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
        let activeLocale = AppLanguagePreferences.shared.resolvedLocale
        let preferredLocale = Locale(identifier: activeLocale.speechLocaleIdentifier)
        guard let recognizer = SFSpeechRecognizer(locale: preferredLocale) ?? SFSpeechRecognizer(),
              recognizer.isAvailable
        else {
            errorMessage = LocalizedBannerMessage(
                "Speech recognition is currently unavailable on this device.",
                zh: "此设备当前无法使用语音识别。"
            )
            CoByteHaptics.warning()
            return
        }

        let authStatus = await requestSpeechAuthorization()
        guard authStatus == .authorized else {
            errorMessage = LocalizedBannerMessage(
                "Enable Speech Recognition in iOS Settings to dictate messages.",
                zh: "请在 iOS 设置中开启「语音识别」权限以使用语音输入。"
            )
            CoByteHaptics.warning()
            return
        }

        let micGranted = await requestMicrophonePermission()
        guard micGranted else {
            errorMessage = LocalizedBannerMessage(
                "Enable Microphone access in iOS Settings to dictate messages.",
                zh: "请在 iOS 设置中开启「麦克风」权限以使用语音输入。"
            )
            CoByteHaptics.warning()
            return
        }

        stop()
        self.transcriptAccumulator.reset(for: activeLocale)
        self.speechRecognizer = recognizer
        self.onTranscriptUpdate = onTranscript

        do {
            let audioSession = AVAudioSession.sharedInstance()
            try audioSession.setCategory(.record, mode: .measurement, options: [.duckOthers])
            try audioSession.setActive(true, options: [.notifyOthersOnDeactivation])

            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = true
            self.recognitionRequest = request
            self.requestBox.set(request)

            let inputNode = audioEngine.inputNode
            let recordingFormat = inputNode.outputFormat(forBus: 0)
            inputNode.removeTap(onBus: 0)
            let box = self.requestBox
            inputNode.installTap(onBus: 0, bufferSize: 1024, format: recordingFormat) { buffer, _ in
                box.append(buffer)
            }

            audioEngine.prepare()
            try audioEngine.start()
            isRecording = true
            liveTranscript = ""
            CoByteHaptics.lightImpact()

            startRecognitionTask(using: recognizer, request: request)
        } catch {
            errorMessage = LocalizedBannerMessage(
                prefix: "Could not start dictation",
                zh: "无法启动语音输入",
                error: error
            )
            stop()
            CoByteHaptics.rigidError()
        }
        #else
        _ = onTranscript
        errorMessage = LocalizedBannerMessage(
            "Voice dictation is available on iOS devices.",
            zh: "语音输入仅在 iOS 设备上可用。"
        )
        #endif
    }

    public func stop() {
        #if canImport(Speech) && canImport(AVFoundation) && os(iOS)
        isRestartingForLocaleChange = false
        taskGeneration &+= 1
        requestBox.set(nil)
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
    private func handleLanguageDidChange() {
        guard isRecording else { return }
        let nextLocale = AppLanguagePreferences.shared.resolvedLocale
        guard transcriptAccumulator.onLanguageSwitch(to: nextLocale) else { return }

        isRestartingForLocaleChange = true
        taskGeneration &+= 1

        let previousRequest = recognitionRequest
        let previousTask = recognitionTask
        requestBox.set(nil)
        recognitionRequest = nil
        recognitionTask = nil
        previousRequest?.endAudio()
        previousTask?.cancel()

        guard let nextRecognizer = SFSpeechRecognizer(
            locale: Locale(identifier: transcriptAccumulator.activeLocaleIdentifier)
        ), nextRecognizer.isAvailable else {
            isRestartingForLocaleChange = false
            errorMessage = LocalizedBannerMessage(
                "Speech recognition is currently unavailable for the selected language on this device.",
                zh: "此设备当前无法使用所选语言的语音识别。"
            )
            CoByteHaptics.warning()
            stop()
            return
        }

        let nextRequest = SFSpeechAudioBufferRecognitionRequest()
        nextRequest.shouldReportPartialResults = true
        speechRecognizer = nextRecognizer
        recognitionRequest = nextRequest
        requestBox.set(nextRequest)
        isRestartingForLocaleChange = false

        startRecognitionTask(using: nextRecognizer, request: nextRequest)
    }

    private func startRecognitionTask(
        using recognizer: SFSpeechRecognizer,
        request: SFSpeechAudioBufferRecognitionRequest
    ) {
        taskGeneration &+= 1
        let generation = taskGeneration
        recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
            let formatted = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal ?? false
            let errBanner = error.map { LocalizedBannerMessage(error: $0) }
            Task { @MainActor [weak self] in
                guard let self,
                      self.isRecording,
                      !self.isRestartingForLocaleChange,
                      self.taskGeneration == generation
                else {
                    return
                }
                if let formatted {
                    let combined = self.transcriptAccumulator.combinedTranscript(currentSegment: formatted)
                    self.liveTranscript = combined
                    self.onTranscriptUpdate?(combined)
                }
                if isFinal || errBanner != nil {
                    if let errBanner, self.isRecording {
                        self.errorMessage = errBanner
                    }
                    self.stop()
                }
            }
        }
    }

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
