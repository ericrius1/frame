import AppKit
import AVFoundation

struct TrimRange: Equatable, Sendable {
    static let minimumDuration: TimeInterval = 0.1

    let start: TimeInterval
    let end: TimeInterval

    var duration: TimeInterval { max(0, end - start) }

    init(start: TimeInterval, end: TimeInterval) {
        self.start = start
        self.end = end
    }

    static func full(duration: TimeInterval) -> TrimRange {
        let safeDuration = duration.isFinite ? max(0, duration) : 0
        return TrimRange(start: 0, end: safeDuration)
    }

    func clamped(to totalDuration: TimeInterval) -> TrimRange {
        let safeTotal = totalDuration.isFinite ? max(0, totalDuration) : 0
        guard safeTotal > 0 else { return TrimRange(start: 0, end: 0) }
        let minSpan = min(Self.minimumDuration, safeTotal)
        let rawStart = start.isFinite ? start : 0
        let rawEnd = end.isFinite ? end : safeTotal
        var clampedStart = min(max(0, rawStart), max(0, safeTotal - minSpan))
        var clampedEnd = min(max(clampedStart + minSpan, rawEnd), safeTotal)
        if clampedEnd - clampedStart < minSpan {
            clampedStart = max(0, clampedEnd - minSpan)
            clampedEnd = min(safeTotal, clampedStart + minSpan)
        }
        return TrimRange(start: clampedStart, end: clampedEnd)
    }

    func movingStart(to candidate: TimeInterval, totalDuration: TimeInterval) -> TrimRange {
        let safeTotal = totalDuration.isFinite ? max(0, totalDuration) : 0
        guard safeTotal > 0 else { return TrimRange(start: 0, end: 0) }
        let current = clamped(to: safeTotal)
        let minSpan = min(Self.minimumDuration, safeTotal)
        let maxStart = max(0, current.end - minSpan)
        let nextStart = min(max(0, candidate.isFinite ? candidate : 0), maxStart)
        return TrimRange(start: nextStart, end: current.end)
    }

    func movingEnd(to candidate: TimeInterval, totalDuration: TimeInterval) -> TrimRange {
        let safeTotal = totalDuration.isFinite ? max(0, totalDuration) : 0
        guard safeTotal > 0 else { return TrimRange(start: 0, end: 0) }
        let current = clamped(to: safeTotal)
        let minSpan = min(Self.minimumDuration, safeTotal)
        let minEnd = min(safeTotal, current.start + minSpan)
        let nextEnd = min(max(minEnd, candidate.isFinite ? candidate : safeTotal), safeTotal)
        return TrimRange(start: current.start, end: nextEnd)
    }

    func isTrimmed(comparedTo totalDuration: TimeInterval, tolerance: TimeInterval = 0.02) -> Bool {
        let safeTotal = totalDuration.isFinite ? max(0, totalDuration) : 0
        guard safeTotal > 0 else { return false }
        let normalized = clamped(to: safeTotal)
        return normalized.start > tolerance || (safeTotal - normalized.end) > tolerance
    }
}

struct TrimmedVideoResult {
    let url: URL
    let thumbnail: NSImage
    let pixelSize: CGSize
    let duration: TimeInterval
}

enum VideoTrimError: LocalizedError {
    case unreadableVideo
    case invalidRange
    case exportUnavailable
    case exportFailed(String)

    var errorDescription: String? {
        switch self {
        case .unreadableVideo:
            return "Frame couldn’t read this recording to trim it."
        case .invalidRange:
            return "Choose a trim range of at least 0.1 seconds."
        case .exportUnavailable:
            return "macOS couldn’t prepare a video exporter for this recording."
        case .exportFailed(let detail):
            return detail.isEmpty ? "The trimmed video couldn’t be exported." : detail
        }
    }
}

enum VideoTrimmer {
    static func formatTime(_ seconds: TimeInterval, includeTenths: Bool = false) -> String {
        let safe = seconds.isFinite ? max(0, seconds) : 0
        if includeTenths {
            let totalTenths = Int((safe * 10).rounded())
            let tenths = totalTenths % 10
            let totalSeconds = totalTenths / 10
            let minutes = totalSeconds / 60
            let secs = totalSeconds % 60
            return String(format: "%d:%02d.%d", minutes, secs, tenths)
        }
        let totalSeconds = Int(safe.rounded())
        return String(format: "%d:%02d", totalSeconds / 60, totalSeconds % 60)
    }

    static func trim(sourceURL: URL,
                     range: TrimRange,
                     outputDirectory: URL? = nil,
                     onProgress: (@Sendable (Double) -> Void)? = nil) async throws -> TrimmedVideoResult {
        let asset = AVURLAsset(url: sourceURL)
        let loadedDuration = try await asset.load(.duration)
        let totalDuration = loadedDuration.seconds
        guard totalDuration.isFinite, totalDuration > 0 else {
            throw VideoTrimError.unreadableVideo
        }

        let videoTracks = try await asset.loadTracks(withMediaType: .video)
        guard let firstVideoTrack = videoTracks.first else {
            throw VideoTrimError.unreadableVideo
        }

        let naturalSize = try await firstVideoTrack.load(.naturalSize)
        let preferredTransform = try await firstVideoTrack.load(.preferredTransform)
        let transformedRect = CGRect(origin: .zero, size: naturalSize).applying(preferredTransform)
        let pixelSize = CGSize(width: abs(transformedRect.width).rounded(),
                               height: abs(transformedRect.height).rounded())

        let clamped = range.clamped(to: totalDuration)
        guard clamped.duration >= min(TrimRange.minimumDuration, totalDuration) - 0.001 else {
            throw VideoTrimError.invalidRange
        }

        let presetCandidates = [AVAssetExportPresetHighestQuality, AVAssetExportPresetPassthrough]
        var exportSession: AVAssetExportSession?
        for preset in presetCandidates {
            if let session = AVAssetExportSession(asset: asset, presetName: preset) {
                exportSession = session
                break
            }
        }
        guard let session = exportSession else {
            throw VideoTrimError.exportUnavailable
        }

        let fileType: AVFileType = session.supportedFileTypes.contains(.mp4) ? .mp4 : .mov
        let fileExtension = fileType == .mp4 ? "mp4" : "mov"
        let folder = try outputDirectory ?? CaptureFiles.directory()
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)

        let stagedURL = folder
            .appendingPathComponent(".Frame-trim-\(UUID().uuidString)")
            .appendingPathExtension(fileExtension)
        defer { try? FileManager.default.removeItem(at: stagedURL) }

        let startTime = CMTime(seconds: clamped.start, preferredTimescale: 600)
        let clipDuration = CMTime(seconds: clamped.duration, preferredTimescale: 600)
        session.timeRange = CMTimeRange(start: startTime, duration: clipDuration)
        session.shouldOptimizeForNetworkUse = true

        let progressTask = Task {
            for await state in session.states(updateInterval: 0.05) {
                if case .exporting(let progress) = state {
                    onProgress?(min(max(progress.fractionCompleted, 0), 1))
                }
            }
        }
        defer { progressTask.cancel() }

        do {
            try await session.export(to: stagedURL, as: fileType)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw VideoTrimError.exportFailed(error.localizedDescription)
        }
        onProgress?(1.0)

        let finalURL = try CaptureFiles.trimmedURL(for: sourceURL, in: folder, fileExtension: fileExtension)
        try FileManager.default.moveItem(at: stagedURL, to: finalURL)

        let exportedAsset = AVURLAsset(url: finalURL)
        let exportedSeconds = (try? await exportedAsset.load(.duration).seconds) ?? clamped.duration
        let finalDuration = exportedSeconds.isFinite && exportedSeconds > 0 ? exportedSeconds : clamped.duration
        let thumbnail = await generateThumbnail(for: finalURL)
            ?? NSImage(systemSymbolName: "video.fill", accessibilityDescription: "Trimmed recording")
            ?? NSImage(size: CGSize(width: 320, height: 180))

        return TrimmedVideoResult(url: finalURL,
                                  thumbnail: thumbnail,
                                  pixelSize: pixelSize.width > 0 && pixelSize.height > 0 ? pixelSize : CGSize(width: 320, height: 180),
                                  duration: finalDuration)
    }

    static func generateThumbnail(for url: URL, maxDimension: CGFloat = 960) async -> NSImage? {
        let asset = AVURLAsset(url: url)
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: maxDimension, height: maxDimension)
        generator.requestedTimeToleranceBefore = CMTime(seconds: 0.1, preferredTimescale: 600)
        generator.requestedTimeToleranceAfter = CMTime(seconds: 0.1, preferredTimescale: 600)
        do {
            let (cgImage, _) = try await generator.image(at: .zero)
            return CaptureThumbnail.image(from: cgImage, maxDimension: Int(maxDimension))
        } catch {
            return nil
        }
    }

    static func generateFilmstrip(for url: URL, frameCount: Int = 12, maxHeight: CGFloat = 110) async -> [NSImage] {
        guard frameCount > 0 else { return [] }
        let asset = AVURLAsset(url: url)
        guard let loadedDuration = try? await asset.load(.duration),
              loadedDuration.seconds.isFinite, loadedDuration.seconds > 0 else {
            return []
        }

        let total = loadedDuration.seconds
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: maxHeight * 2.4, height: maxHeight)
        let tolerance = CMTime(seconds: min(0.25, max(0.05, total / Double(max(frameCount * 2, 1)))), preferredTimescale: 600)
        generator.requestedTimeToleranceBefore = tolerance
        generator.requestedTimeToleranceAfter = tolerance

        let times: [CMTime] = (0..<frameCount).map { index in
            let fraction = frameCount == 1 ? 0 : (Double(index) + 0.5) / Double(frameCount)
            return CMTime(seconds: min(max(0, total * fraction), max(0, total - 0.01)), preferredTimescale: 600)
        }

        var frames: [NSImage] = []
        frames.reserveCapacity(frameCount)
        for await result in generator.images(for: times) {
            if Task.isCancelled { break }
            if case .success(_, let cgImage, _) = result {
                frames.append(NSImage(cgImage: cgImage, size: CGSize(width: cgImage.width, height: cgImage.height)))
            }
        }
        return frames
    }
}
