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
let request = SFSpeechAudioBufferRecognitionRequest()
let locale = Locale(identifier: CommandLine.arguments.last == "es" ? "es-ES" : "en-US")
let recognizer = SFSpeechRecognizer(locale: locale)
var task: SFSpeechRecognitionTask?
var finishing = false

func stop() {
    guard !finishing else { return }
    finishing = true
    guard engine.isRunning else { exit(0) }
    engine.stop()
    engine.inputNode.removeTap(onBus: 0)
    request.endAudio()
    DispatchQueue.main.asyncAfter(deadline: .now() + 3) { exit(0) }
}

func start() {
    guard let recognizer, recognizer.isAvailable else { fail("unavailable") }
    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else { fail("audio-capture") }
    request.shouldReportPartialResults = true
    if recognizer.supportsOnDeviceRecognition { request.requiresOnDeviceRecognition = true }
    input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
        request.append(buffer)
    }
    task = recognizer.recognitionTask(with: request) { result, error in
        if let result {
            emit(["text": result.bestTranscription.formattedString])
            if result.isFinal { exit(0) }
        }
        if error != nil {
            if finishing { exit(0) }
            fail("unavailable")
        }
    }
    do { try engine.start() } catch { fail("audio-capture") }
    emit(["listening": true])
    DispatchQueue.main.asyncAfter(deadline: .now() + 60) { stop() }
}

// EOF also occurs when the client closes, reloads or switches chats.
DispatchQueue.global().async {
    _ = readLine()
    DispatchQueue.main.async { stop() }
}
SFSpeechRecognizer.requestAuthorization { status in
    guard status == .authorized else { fail("not-allowed") }
    AVCaptureDevice.requestAccess(for: .audio) { allowed in
        guard allowed else { fail("not-allowed") }
        DispatchQueue.main.async { start() }
    }
}
RunLoop.main.run()
