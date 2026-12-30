import AVFoundation
import Speech

// One short-lived process per press. Audio stays out of ADE's web view and service.
func emit(_ event: [String: Any]) {
    guard var line = try? JSONSerialization.data(withJSONObject: event) else { return }
    line.append(10)
    FileHandle.standardOutput.write(line)
}

func fail(_ code: String) -> Never {
    emit(["error": code])
    exit(1)
}

guard Bundle.main.object(forInfoDictionaryKey: "NSMicrophoneUsageDescription") != nil,
      Bundle.main.object(forInfoDictionaryKey: "NSSpeechRecognitionUsageDescription") != nil
else { fail("configuration") }
if CommandLine.arguments.contains("--check") { exit(0) }

let engine = AVAudioEngine()
let locale = Locale(identifier: CommandLine.arguments.last == "es" ? "es_ES" : "en_US")
var recognizer: SFSpeechRecognizer?
var task: SFSpeechRecognitionTask?
var finishing = false
var endAudio: (() -> Void)?

func stop() {
    guard !finishing else { return }
    finishing = true
    guard engine.isRunning else { exit(0) }
    engine.stop()
    engine.inputNode.removeTap(onBus: 0)
    endAudio?()
    DispatchQueue.main.asyncAfter(deadline: .now() + 3) { exit(0) }
}

@Sendable func capture(format: AVAudioFormat, append: @escaping (AVAudioPCMBuffer) -> Void) {
    let input = engine.inputNode
    do {
        #if compiler(>=6.4)
        if #available(macOS 27, *) {
            try input.installAudioTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
                append(AVAudioPCMBuffer(copying: buffer))
            }
        } else {
            input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in append(buffer) }
        }
        #else
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in append(buffer) }
        #endif
        try engine.start()
    } catch { fail("audio-capture") }
    emit(["listening": true])
    DispatchQueue.main.asyncAfter(deadline: .now() + 60) { stop() }
}

#if compiler(>=6.2)
// SpeechTranscriber uses installed language assets even when Siri and keyboard
// dictation are off. Convert each hardware buffer to the analyzer's PCM format.
@available(macOS 26, *)
@MainActor
@Sendable func transcribe(format: AVAudioFormat) async throws {
    let module = SpeechTranscriber(locale: locale, preset: .progressiveTranscription)
    let analyzer = SpeechAnalyzer(modules: [module])
    guard let target = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [module]),
          let converter = AVAudioConverter(from: format, to: target) else { fail("audio-capture") }
    let (stream, source) = AsyncStream<AnalyzerInput>.makeStream()
    try await analyzer.start(inputSequence: stream)
    endAudio = {
        source.finish()
        Task {
            do { try await analyzer.finalizeAndFinishThroughEndOfInput() }
            catch { fail("unavailable") }
        }
    }
    capture(format: format) { buffer in
        let frames = ceil(Double(buffer.frameLength) * target.sampleRate / format.sampleRate)
        guard let output = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: AVAudioFrameCount(frames))
        else { fail("audio-capture") }
        var sent = false
        let status = converter.convert(to: output, error: nil) { _, state in
            state.pointee = sent ? .noDataNow : .haveData
            if sent { return nil }
            sent = true
            return buffer
        }
        if status == .error { fail("audio-capture") }
        if output.frameLength > 0 { source.yield(AnalyzerInput(buffer: output)) }
    }
    var committed = ""
    for try await result in module.results {
        let text = committed + String(result.text.characters)
        emit(["text": text])
        if result.isFinal { committed = text }
    }
    if committed.isEmpty { fail("no-speech") }
    exit(0)
}
#endif

func legacy(format: AVAudioFormat) {
    recognizer = SFSpeechRecognizer(locale: locale)
    guard let recognizer, recognizer.isAvailable else { fail("unavailable") }
    let request = SFSpeechAudioBufferRecognitionRequest()
    endAudio = { request.endAudio() }
    request.shouldReportPartialResults = true
    if recognizer.supportsOnDeviceRecognition { request.requiresOnDeviceRecognition = true }
    task = recognizer.recognitionTask(with: request) { result, error in
        if let result {
            emit(["text": result.bestTranscription.formattedString])
            if result.isFinal { exit(0) }
        }
        if let error = error as NSError? {
            if error.domain == "kLSRErrorDomain" && error.code == 201 { fail("dictation-disabled") }
            if finishing { exit(0) }
            fail("unavailable")
        }
    }
    capture(format: format) { request.append($0) }
}

// EOF also occurs when the client closes, reloads or switches chats.
DispatchQueue.global().async {
    _ = readLine()
    DispatchQueue.main.async { stop() }
}
AVCaptureDevice.requestAccess(for: .audio) { allowed in
    guard allowed else { fail("not-allowed") }
    Task { @MainActor in
        let format = engine.inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { fail("audio-capture") }
        #if compiler(>=6.2)
        if #available(macOS 26, *), SpeechTranscriber.isAvailable,
           await SpeechTranscriber.installedLocales.contains(locale) {
            do { try await transcribe(format: format) }
            catch { fail("unavailable") }
            return
        }
        #endif
        SFSpeechRecognizer.requestAuthorization { status in
            guard status == .authorized else { fail("not-allowed") }
            DispatchQueue.main.async { legacy(format: format) }
        }
    }
}
RunLoop.main.run()
