import Foundation
import Vision

// Read length-prefixed JPEG frames from FFmpeg via Python.
let input = FileHandle.standardInput
func readExactly(_ count:Int) -> Data? {
    var result = Data()
    while result.count < count {
        let bytes = input.readData(ofLength:count-result.count)
        if bytes.isEmpty { return nil }
        result.append(bytes)
    }
    return result
}
while let header = readExactly(4) {
    let length = header.reduce(0) { $0 * 256 + Int($1) }
    guard length > 0, length < 33554432, let frame = readExactly(length) else {exit(2)}
    autoreleasepool {
        do {
            let req = VNRecognizeTextRequest()
            req.recognitionLevel = .accurate
            req.recognitionLanguages = ["zh-Hans","en-US"]
            req.usesCPUOnly = true
            try VNImageRequestHandler(data:frame,options:[:]).perform([req])
            let lines = (req.results ?? []).compactMap { $0.topCandidates(1).first }.filter{$0.confidence >= 0.4}.map{$0.string.trimmingCharacters(in:.whitespaces)}
            FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject:lines))
            FileHandle.standardOutput.write(Data([10]))
        } catch {FileHandle.standardError.write(Data(String(describing:error).utf8));exit(3)}
    }
}
