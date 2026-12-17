import AppKit
import AVFoundation
import CoreVideo
import XCTest
@testable import Frame

final class VideoTrimmerTests: XCTestCase {
    func testTrimRangeClampsAndEnforcesMinimumSpan() {
        let clamped = TrimRange(start: -2, end: 15).clamped(to: 10)
        XCTAssertEqual(clamped, TrimRange(start: 0, end: 10))
        XCTAssertFalse(clamped.isTrimmed(comparedTo: 10))

        let movedStart = clamped.movingStart(to: 9.98, totalDuration: 10)
        XCTAssertEqual(movedStart.end, 10, accuracy: 0.0001)
        XCTAssertEqual(movedStart.duration, TrimRange.minimumDuration, accuracy: 0.0001)
        XCTAssertTrue(movedStart.isTrimmed(comparedTo: 10))

        let movedEnd = TrimRange(start: 3, end: 8).movingEnd(to: 2.5, totalDuration: 10)
        XCTAssertEqual(movedEnd.start, 3, accuracy: 0.0001)
        XCTAssertEqual(movedEnd.end, 3 + TrimRange.minimumDuration, accuracy: 0.0001)

        let tiny = TrimRange(start: 0, end: 0.04).clamped(to: 0.04)
        XCTAssertEqual(tiny.start, 0, accuracy: 0.0001)
        XCTAssertEqual(tiny.end, 0.04, accuracy: 0.0001)
    }

    func testTimeFormattingHandlesMinutesSecondsAndTenths() {
        XCTAssertEqual(VideoTrimmer.formatTime(0, includeTenths: false), "0:00")
        XCTAssertEqual(VideoTrimmer.formatTime(65.4, includeTenths: false), "1:05")
        XCTAssertEqual(VideoTrimmer.formatTime(65.44, includeTenths: true), "1:05.4")
        XCTAssertEqual(VideoTrimmer.formatTime(59.96, includeTenths: true), "1:00.0")
        XCTAssertEqual(VideoTrimmer.formatTime(-3, includeTenths: true), "0:00.0")
    }

    func testTrimmedOutputURLStripsExistingSuffixAndAvoidsCollisions() throws {
        let root = try makeTemporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }

        let source = root.appendingPathComponent("Frame Recording 2026-11-25 at 07.40.00 ABCD.mp4")
        let first = try CaptureFiles.trimmedURL(for: source, in: root)
        XCTAssertEqual(first.lastPathComponent, "Frame Recording 2026-11-25 at 07.40.00 ABCD (Trimmed).mp4")

        try Data("v1".utf8).write(to: first)
        let second = try CaptureFiles.trimmedURL(for: first, in: root)
        XCTAssertEqual(second.lastPathComponent, "Frame Recording 2026-11-25 at 07.40.00 ABCD (Trimmed 2).mp4")

        try Data("v2".utf8).write(to: second)
        let third = try CaptureFiles.trimmedURL(for: second, in: root)
        XCTAssertEqual(third.lastPathComponent, "Frame Recording 2026-11-25 at 07.40.00 ABCD (Trimmed 3).mp4")
    }

    func testRealVideoTrimExportsAccurateClipGeneratesFilmstripAndPreservesOriginal() async throws {
        let root = try makeTemporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }

        let sourceURL = root.appendingPathComponent("Sample Recording.mp4")
        try await writeSyntheticVideo(to: sourceURL, width: 320, height: 180, fps: 30, durationSeconds: 3.0)
        let originalData = try Data(contentsOf: sourceURL)

        let filmstrip = await VideoTrimmer.generateFilmstrip(for: sourceURL, frameCount: 6)
        XCTAssertEqual(filmstrip.count, 6)

        let result = try await VideoTrimmer.trim(
            sourceURL: sourceURL,
            range: TrimRange(start: 0.7, end: 2.1),
            outputDirectory: root
        )

        XCTAssertNotEqual(result.url, sourceURL)
        XCTAssertTrue(FileManager.default.fileExists(atPath: result.url.path))
        XCTAssertEqual(result.url.pathExtension, "mp4")
        XCTAssertEqual(result.pixelSize, CGSize(width: 320, height: 180))
        XCTAssertEqual(result.duration, 1.4, accuracy: 0.2)
        XCTAssertGreaterThan(result.thumbnail.size.width, 0)
        XCTAssertGreaterThan(result.thumbnail.size.height, 0)
        XCTAssertEqual(try Data(contentsOf: sourceURL), originalData, "Original recording must remain untouched.")

        let files = try FileManager.default.contentsOfDirectory(atPath: root.path)
        XCTAssertFalse(files.contains { $0.hasPrefix(".Frame-trim-") }, "No temporary export files should remain.")
    }

    func testPreviewControllerTrimUpdatesCardSavesTrimmedFileAndSupportsRevert() async throws {
        let root = try makeTemporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }

        let sourceURL = root.appendingPathComponent("Original.mp4")
        try await writeSyntheticVideo(to: sourceURL, width: 240, height: 160, fps: 30, durationSeconds: 2.5)
        let trimmed = try await VideoTrimmer.trim(
            sourceURL: sourceURL,
            range: TrimRange(start: 0.5, end: 1.7),
            outputDirectory: root
        )

        let savedExpectation = expectation(description: "Trimmed recording saves to configured folder")
        let saveFolder = root.appendingPathComponent("Saved", isDirectory: true)
        let suiteName = "Frame.VideoTrimmerTests.\(UUID().uuidString)"
        defer { UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName) }

        let (controller, originalItem) = try await MainActor.run { () throws -> (PreviewController, CaptureItem) in
            let app = NSApplication.shared
            app.setActivationPolicy(.prohibited)
            let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
            let settings = CaptureSettings(defaults: defaults)
            settings.setSaveDirectory(saveFolder)
            let controller = PreviewController(settings: settings, presentsWindows: false)
            let thumb = NSImage(size: CGSize(width: 240, height: 160))
            let item = CaptureItem(kind: .recording, url: sourceURL, thumbnail: thumb,
                                   pixelSize: CGSize(width: 240, height: 160), duration: 2.5)
            controller.show(item)
            controller.onSaveFinished = { error in
                XCTAssertNil(error)
                savedExpectation.fulfill()
            }
            controller.applyTrimmedMedia(for: item.id, result: trimmed, andSave: true)
            return (controller, item)
        }

        await fulfillment(of: [savedExpectation], timeout: 5)

        try await MainActor.run {
            let updated = try XCTUnwrap(controller.captureItems.first)
            XCTAssertEqual(updated.id, originalItem.id)
            XCTAssertEqual(updated.url, trimmed.url)
            XCTAssertTrue(updated.isTrimmed)
            XCTAssertEqual(updated.duration ?? 0, trimmed.duration, accuracy: 0.05)

            let savedFile = saveFolder.appendingPathComponent(trimmed.url.lastPathComponent)
            XCTAssertTrue(FileManager.default.fileExists(atPath: savedFile.path))
            XCTAssertEqual(try Data(contentsOf: savedFile), try Data(contentsOf: trimmed.url))

            controller.revertToOriginal(for: originalItem.id)
            let reverted = try XCTUnwrap(controller.captureItems.first)
            XCTAssertEqual(reverted.url, sourceURL)
            XCTAssertFalse(reverted.isTrimmed)

            controller.dismiss(originalItem.id)
        }
    }

    private func makeTemporaryDirectory() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("Frame-VideoTrimmerTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func writeSyntheticVideo(to url: URL, width: Int, height: Int, fps: Int32, durationSeconds: Double) async throws {
        let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
        let settings: [String: Any] = [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: width,
            AVVideoHeightKey: height
        ]
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
        input.expectsMediaDataInRealTime = false
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(
            assetWriterInput: input,
            sourcePixelBufferAttributes: [
                kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
                kCVPixelBufferWidthKey as String: width,
                kCVPixelBufferHeightKey as String: height
            ]
        )
        writer.add(input)
        XCTAssertTrue(writer.startWriting())
        writer.startSession(atSourceTime: .zero)

        let totalFrames = Int((Double(fps) * durationSeconds).rounded())
        for frame in 0..<totalFrames {
            while !input.isReadyForMoreMediaData {
                try await Task.sleep(for: .milliseconds(5))
            }
            var pixelBuffer: CVPixelBuffer?
            let pool = try XCTUnwrap(adaptor.pixelBufferPool)
            XCTAssertEqual(CVPixelBufferPoolCreatePixelBuffer(nil, pool, &pixelBuffer), kCVReturnSuccess)
            let buffer = try XCTUnwrap(pixelBuffer)
            CVPixelBufferLockBaseAddress(buffer, [])
            if let base = CVPixelBufferGetBaseAddress(buffer) {
                let bytesPerRow = CVPixelBufferGetBytesPerRow(buffer)
                let colorValue = UInt8((frame * 255) / max(1, totalFrames - 1))
                for y in 0..<height {
                    let row = base.advanced(by: y * bytesPerRow).assumingMemoryBound(to: UInt8.self)
                    for x in 0..<width {
                        row[x * 4 + 0] = colorValue       // B
                        row[x * 4 + 1] = 200              // G
                        row[x * 4 + 2] = 255 - colorValue // R
                        row[x * 4 + 3] = 255              // A
                    }
                }
            }
            CVPixelBufferUnlockBaseAddress(buffer, [])
            let pts = CMTime(value: CMTimeValue(frame), timescale: fps)
            XCTAssertTrue(adaptor.append(buffer, withPresentationTime: pts))
        }

        input.markAsFinished()
        await writer.finishWriting()
        if writer.status != .completed {
            throw writer.error ?? VideoTrimError.exportFailed("Synthetic video writer failed.")
        }
    }
}
