import Foundation
import XCTest
@testable import Frame

final class MediaPipelineClientTests: XCTestCase {
    private static let testEndpoint = "https://pipeline.example.test:8805/api/ingest/upload"

    func testDefaultsAndPersistenceAcrossReinitialization() async throws {
        let suite = "Frame.MediaPipelineTests.\(UUID().uuidString)"
        defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }

        try await MainActor.run {
            let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
            let client = MediaPipelineClient(defaults: defaults)
            XCTAssertTrue(client.enabled)
            XCTAssertTrue(client.autoSendRecordings)
            XCTAssertEqual(client.endpointURLString, MediaPipelineClient.defaultEndpointURL)
            XCTAssertEqual(client.series, "day-in-the-life")
            XCTAssertEqual(client.courseDay, "")
            // No endpoint ships by default, so nothing is sent until one is configured.
            XCTAssertEqual(MediaPipelineClient.defaultEndpointURL, "")
            XCTAssertFalse(client.shouldAutoSendRecordings)
            client.endpointURLString = Self.testEndpoint
            XCTAssertTrue(client.shouldAutoSendRecordings)

            client.enabled = false
            client.autoSendRecordings = false
            client.endpointURLString = "https://custom.pipeline.test:9000/api/ingest/upload"
            client.series = "deep-atlas-intensive"
            client.courseDay = "3"
            XCTAssertFalse(client.shouldAutoSendRecordings)

            let reloaded = MediaPipelineClient(defaults: defaults)
            XCTAssertFalse(reloaded.enabled)
            XCTAssertFalse(reloaded.autoSendRecordings)
            XCTAssertEqual(reloaded.endpointURLString, "https://custom.pipeline.test:9000/api/ingest/upload")
            XCTAssertEqual(reloaded.series, "deep-atlas-intensive")
            XCTAssertEqual(reloaded.courseDay, "3")
        }
    }

    func testBuildUploadRequestIncludesRequiredQueryParamsAndHeaders() throws {
        let fileURL = URL(fileURLWithPath: "/tmp/Frame Recording 2026-12-03.mp4")
        let config = MediaPipelineConfiguration(
            enabled: true,
            endpointURLString: Self.testEndpoint,
            autoSendRecordings: true,
            series: "deep-atlas-intensive",
            courseDay: "2"
        )

        let request = try MediaPipelineClient.buildUploadRequest(
            fileURL: fileURL,
            configuration: config,
            title: "Multi-agent demo",
            notes: "Day 2 live clip — 100% WebGPU!\nNext: trim",
            tags: ["trimmed", "frame", "day-2"]
        )

        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/octet-stream")

        let encodedNotes = try XCTUnwrap(request.value(forHTTPHeaderField: "X-Ingest-Notes"))
        XCTAssertFalse(encodedNotes.contains("\n"))
        XCTAssertFalse(encodedNotes.contains(" "))
        XCTAssertEqual(encodedNotes.removingPercentEncoding, "Day 2 live clip — 100% WebGPU!\nNext: trim")

        let components = try XCTUnwrap(URLComponents(url: try XCTUnwrap(request.url), resolvingAgainstBaseURL: false))
        XCTAssertEqual(components.scheme, "https")
        XCTAssertEqual(components.host, "pipeline.example.test")
        XCTAssertEqual(components.port, 8805)
        XCTAssertEqual(components.path, "/api/ingest/upload")

        let params = Dictionary(uniqueKeysWithValues: (components.queryItems ?? []).map { ($0.name, $0.value ?? "") })
        XCTAssertEqual(params["filename"], "Frame Recording 2026-12-03.mp4")
        XCTAssertEqual(params["sourceApp"], "frame")
        XCTAssertEqual(params["machine"], "macbook-pro-m3-max")
        XCTAssertEqual(params["series"], "deep-atlas-intensive")
        XCTAssertEqual(params["courseDay"], "2")
        XCTAssertEqual(params["title"], "Multi-agent demo")
        XCTAssertEqual(params["tags"], "frame,deep-atlas-intensive,mac-m3-max,trimmed,day-2")
    }

    func testBuildUploadRequestOmitsEmptyOptionalFieldsAndRejectsInvalidURL() throws {
        let fileURL = URL(fileURLWithPath: "/tmp/Clip.png")
        let config = MediaPipelineConfiguration(
            enabled: true,
            endpointURLString: Self.testEndpoint,
            autoSendRecordings: true,
            series: "day-in-the-life",
            courseDay: "   "
        )

        let request = try MediaPipelineClient.buildUploadRequest(
            fileURL: fileURL,
            configuration: config,
            title: "  ",
            notes: " \n ",
            tags: ["screenshot"]
        )
        XCTAssertNil(request.value(forHTTPHeaderField: "X-Ingest-Notes"))
        let components = try XCTUnwrap(URLComponents(url: try XCTUnwrap(request.url), resolvingAgainstBaseURL: false))
        let names = Set((components.queryItems ?? []).map(\.name))
        XCTAssertFalse(names.contains("courseDay"))
        XCTAssertFalse(names.contains("title"))
        let tagsItem = components.queryItems?.first(where: { $0.name == "tags" })?.value
        XCTAssertEqual(tagsItem, "frame,day-in-the-life,mac-m3-max,screenshot")

        var invalidConfig = config
        invalidConfig.endpointURLString = "not a url"
        XCTAssertThrowsError(try MediaPipelineClient.buildUploadRequest(fileURL: fileURL, configuration: invalidConfig)) { error in
            XCTAssertEqual(error as? MediaPipelineError, .invalidEndpointURL("not a url"))
        }
    }

    func testHealthCheckURLMapsIngestEndpointToOverview() throws {
        let ingest = try XCTUnwrap(URL(string: "https://pipeline.example.test:8805/api/ingest/upload?foo=1"))
        XCTAssertEqual(
            MediaPipelineClient.healthCheckURL(for: ingest).absoluteString,
            "https://pipeline.example.test:8805/api/overview"
        )

        let generic = try XCTUnwrap(URL(string: "https://media.example.com/v1/upload"))
        XCTAssertEqual(
            MediaPipelineClient.healthCheckURL(for: generic).absoluteString,
            "https://media.example.com/v1/upload"
        )
    }

    func testDecodeUploadResponseHandlesSuccessSingularZeroAndErrors() throws {
        let successJSON = Data("""
        {
          "ok": true,
          "record": {
            "id": "rec_987",
            "clips": [{ "id": "clip_1" }, { "id": "clip_2", "extra": 42 }]
          },
          "draftedCount": 5
        }
        """.utf8)
        let decoded = try MediaPipelineClient.decodeUploadResponse(data: successJSON, statusCode: 201)
        XCTAssertEqual(decoded.recordId, "rec_987")
        XCTAssertEqual(decoded.clipCount, 2)
        XCTAssertEqual(decoded.draftedCount, 5)
        XCTAssertEqual(decoded.statusCode, 201)
        XCTAssertEqual(decoded.badgeSummary, "Sent (5 drafts)")

        let oneDraft = try MediaPipelineClient.decodeUploadResponse(
            data: Data(#"{"ok":true,"record":{"id":"r1","clips":[]},"draftedCount":1}"#.utf8),
            statusCode: 201
        )
        XCTAssertEqual(oneDraft.badgeSummary, "Sent (1 draft)")

        let zeroDrafts = try MediaPipelineClient.decodeUploadResponse(
            data: Data(#"{"ok":true,"draftedCount":0}"#.utf8),
            statusCode: 200
        )
        XCTAssertEqual(zeroDrafts.badgeSummary, "Sent")

        let serverError = Data(#"{"ok":false,"error":"Unsupported file type"}"#.utf8)
        XCTAssertThrowsError(try MediaPipelineClient.decodeUploadResponse(data: serverError, statusCode: 400)) { error in
            XCTAssertEqual(error as? MediaPipelineError, .serverRejected(statusCode: 400, message: "Unsupported file type"))
        }

        XCTAssertThrowsError(try MediaPipelineClient.decodeUploadResponse(data: Data("not-json".utf8), statusCode: 201)) { error in
            XCTAssertEqual(error as? MediaPipelineError, .invalidResponse)
        }
    }

    func testUploadStreamsRawFileBytesAndHandlesOfflineGracefully() async throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("Frame-PipelineTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let fileURL = tempDir.appendingPathComponent("Frame-Recording-Test.mp4")
        let payload = Data((0..<2048).map { UInt8(($0 * 7) % 251) })
        try payload.write(to: fileURL)

        let suite = "Frame.MediaPipelineUploadTests.\(UUID().uuidString)"
        defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }

        let sessionConfig = URLSessionConfiguration.ephemeral
        sessionConfig.protocolClasses = [MockPipelineURLProtocol.self]
        let session = URLSession(configuration: sessionConfig)

        var capturedBody = Data()
        var capturedURL: URL?
        MockPipelineURLProtocol.handler = { request, body in
            capturedURL = request.url
            capturedBody = body
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 201,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            let json = Data(#"{"ok":true,"record":{"id":"rec_live_1","clips":[{"id":"c1"}]},"draftedCount":4}"#.utf8)
            return (response, json)
        }
        defer { MockPipelineURLProtocol.handler = nil }

        let client = try await MainActor.run { () throws -> MediaPipelineClient in
            let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
            let client = MediaPipelineClient(defaults: defaults, session: session)
            client.endpointURLString = Self.testEndpoint
            return client
        }
        let result = try await client.upload(fileURL: fileURL, notes: "Great build moment")

        XCTAssertEqual(result.recordId, "rec_live_1")
        XCTAssertEqual(result.draftedCount, 4)
        XCTAssertEqual(capturedBody, payload)
        XCTAssertTrue(capturedURL?.query?.contains("filename=Frame-Recording-Test.mp4") == true)

        // Verify offline error handling does not crash and returns a clear message
        MockPipelineURLProtocol.handler = { _, _ in
            throw URLError(.cannotConnectToHost)
        }
        do {
            _ = try await client.upload(fileURL: fileURL)
            XCTFail("Expected offline upload to throw")
        } catch let error as MediaPipelineError {
            XCTAssertEqual(error, .networkUnavailable("Pipeline server isn’t reachable on that port."))
        }

        let healthOffline = await client.testConnection()
        if case .unreachable(let reason) = healthOffline {
            XCTAssertFalse(reason.isEmpty)
        } else {
            XCTFail("Expected unreachable health status when host is offline")
        }

        // Verify disabled pipeline throws .disabled
        await MainActor.run { client.enabled = false }
        do {
            _ = try await client.upload(fileURL: fileURL)
            XCTFail("Expected disabled pipeline to throw")
        } catch let error as MediaPipelineError {
            XCTAssertEqual(error, .disabled)
        }
    }
}

private final class MockPipelineURLProtocol: URLProtocol {
    static var handler: ((URLRequest, Data) throws -> (HTTPURLResponse, Data))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        let body = Self.readBody(from: request)
        do {
            let (response, data) = try handler(request, body)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}

    private static func readBody(from request: URLRequest) -> Data {
        if let direct = request.httpBody {
            return direct
        }
        guard let stream = request.httpBodyStream else { return Data() }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            if count > 0 {
                data.append(buffer, count: count)
            } else {
                break
            }
        }
        return data
    }
}
