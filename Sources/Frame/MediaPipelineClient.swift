import Foundation
import Combine

struct MediaPipelineUploadResult: Equatable, Sendable {
    let recordId: String?
    let clipCount: Int
    let draftedCount: Int
    let statusCode: Int

    var badgeSummary: String {
        if draftedCount > 0 {
            return "Sent (\(draftedCount) \(draftedCount == 1 ? "draft" : "drafts"))"
        }
        return "Sent"
    }
}

enum MediaPipelineState: Equatable, Sendable {
    case idle
    case uploading
    case sent(MediaPipelineUploadResult)
    case failed(String)

    var isUploading: Bool {
        if case .uploading = self { return true }
        return false
    }

    var badgeText: String? {
        switch self {
        case .idle:
            return nil
        case .uploading:
            return "Piping…"
        case .sent(let result):
            return result.badgeSummary
        case .failed:
            return "Pipeline failed"
        }
    }

    var errorMessage: String? {
        if case .failed(let message) = self { return message }
        return nil
    }
}

enum MediaPipelineHealthStatus: Equatable, Sendable {
    case idle
    case checking
    case reachable(latencyMs: Int)
    case unreachable(String)
}

enum MediaPipelineError: LocalizedError, Equatable, Sendable {
    case disabled
    case invalidEndpointURL(String)
    case missingFile(String)
    case serverRejected(statusCode: Int, message: String)
    case invalidResponse
    case networkUnavailable(String)

    var errorDescription: String? {
        switch self {
        case .disabled:
            return "Media pipeline is disabled in Settings."
        case .invalidEndpointURL(let raw):
            return raw.isEmpty ? "Pipeline endpoint URL is empty." : "Invalid pipeline URL: \(raw)"
        case .missingFile(let path):
            return "Capture file is missing at \(path)."
        case .serverRejected(let statusCode, let message):
            return "Pipeline returned HTTP \(statusCode): \(message)"
        case .invalidResponse:
            return "Pipeline returned an unexpected response."
        case .networkUnavailable(let message):
            return message
        }
    }
}

struct MediaPipelineConfiguration: Equatable, Sendable {
    var enabled: Bool
    var endpointURLString: String
    var autoSendRecordings: Bool
    var series: String
    var courseDay: String
    var sourceApp: String = MediaPipelineClient.defaultSourceApp
    var machine: String = MediaPipelineClient.defaultMachine
}

@MainActor
final class MediaPipelineClient: ObservableObject {
    static let shared = MediaPipelineClient()

    /// Empty by default: nothing is uploaded until an endpoint is configured in Settings.
    nonisolated static let defaultEndpointURL = ""
    nonisolated static let defaultSeries = "day-in-the-life"
    nonisolated static let defaultCourseDay = ""
    nonisolated static let defaultSourceApp = "frame"
    nonisolated static let defaultMachine = "macbook-pro-m3-max"
    nonisolated static let suggestedSeries = [
        "day-in-the-life",
        "deep-atlas-intensive",
        "shipped-proof"
    ]

    enum Keys {
        static let enabled = "pipelineEnabled"
        static let endpointURL = "pipelineEndpointURL"
        static let autoSendRecordings = "pipelineAutoSendRecordings"
        static let series = "pipelineSeries"
        static let courseDay = "pipelineCourseDay"
    }

    @Published var enabled: Bool {
        didSet { defaults.set(enabled, forKey: Keys.enabled) }
    }
    @Published var endpointURLString: String {
        didSet { defaults.set(endpointURLString, forKey: Keys.endpointURL) }
    }
    @Published var autoSendRecordings: Bool {
        didSet { defaults.set(autoSendRecordings, forKey: Keys.autoSendRecordings) }
    }
    @Published var series: String {
        didSet { defaults.set(series, forKey: Keys.series) }
    }
    @Published var courseDay: String {
        didSet { defaults.set(courseDay, forKey: Keys.courseDay) }
    }
    @Published private(set) var healthStatus: MediaPipelineHealthStatus = .idle

    private let defaults: UserDefaults
    private let session: URLSession
    let sourceApp: String
    let machine: String

    init(
        defaults: UserDefaults = .standard,
        session: URLSession? = nil,
        sourceApp: String = MediaPipelineClient.defaultSourceApp,
        machine: String = MediaPipelineClient.defaultMachine
    ) {
        self.defaults = defaults
        self.sourceApp = sourceApp
        self.machine = machine

        if let session {
            self.session = session
        } else {
            let config = URLSessionConfiguration.ephemeral
            config.waitsForConnectivity = false
            config.timeoutIntervalForRequest = 60
            config.timeoutIntervalForResource = 300
            self.session = URLSession(configuration: config)
        }

        if let storedEnabled = defaults.object(forKey: Keys.enabled) as? Bool {
            self.enabled = storedEnabled
        } else {
            self.enabled = true
        }

        if let storedURL = defaults.string(forKey: Keys.endpointURL), !storedURL.isEmpty {
            self.endpointURLString = storedURL
        } else {
            self.endpointURLString = Self.defaultEndpointURL
        }

        if let storedAuto = defaults.object(forKey: Keys.autoSendRecordings) as? Bool {
            self.autoSendRecordings = storedAuto
        } else {
            self.autoSendRecordings = true
        }

        if let storedSeries = defaults.string(forKey: Keys.series) {
            self.series = storedSeries
        } else {
            self.series = Self.defaultSeries
        }

        if let storedCourseDay = defaults.string(forKey: Keys.courseDay) {
            self.courseDay = storedCourseDay
        } else {
            self.courseDay = Self.defaultCourseDay
        }
    }

    var configuration: MediaPipelineConfiguration {
        MediaPipelineConfiguration(
            enabled: enabled,
            endpointURLString: endpointURLString,
            autoSendRecordings: autoSendRecordings,
            series: series,
            courseDay: courseDay,
            sourceApp: sourceApp,
            machine: machine
        )
    }

    var shouldAutoSendRecordings: Bool {
        enabled && autoSendRecordings && Self.validatedEndpointURL(from: endpointURLString) != nil
    }

    var statusSummary: String {
        guard enabled else { return "Disabled" }
        let trimmedSeries = series.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedDay = courseDay.trimmingCharacters(in: .whitespacesAndNewlines)
        var parts: [String] = [autoSendRecordings ? "Auto-piping" : "Manual"]
        if !trimmedSeries.isEmpty { parts.append(trimmedSeries) }
        if !trimmedDay.isEmpty { parts.append("Day \(trimmedDay)") }
        return parts.joined(separator: " · ")
    }

    func resetEndpointToDefault() {
        endpointURLString = Self.defaultEndpointURL
        healthStatus = .idle
    }

    func upload(
        fileURL: URL,
        title: String? = nil,
        notes: String? = nil,
        tags: [String] = []
    ) async throws -> MediaPipelineUploadResult {
        let config = configuration
        guard config.enabled else {
            throw MediaPipelineError.disabled
        }
        guard FileManager.default.fileExists(atPath: fileURL.path) else {
            throw MediaPipelineError.missingFile(fileURL.path)
        }
        let request = try Self.buildUploadRequest(
            fileURL: fileURL,
            configuration: config,
            title: title,
            notes: notes,
            tags: tags
        )
        let session = self.session
        return try await Self.performUpload(fileURL: fileURL, request: request, session: session)
    }

    @discardableResult
    func testConnection() async -> MediaPipelineHealthStatus {
        let raw = endpointURLString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let endpointURL = Self.validatedEndpointURL(from: raw) else {
            let status = MediaPipelineHealthStatus.unreachable(MediaPipelineError.invalidEndpointURL(raw).localizedDescription)
            healthStatus = status
            return status
        }

        healthStatus = .checking
        let probeURL = Self.healthCheckURL(for: endpointURL)
        let session = self.session
        let status = await Self.performHealthCheck(url: probeURL, session: session)
        healthStatus = status
        return status
    }

    // MARK: - Pure Request & Response Helpers

    nonisolated static func validatedEndpointURL(from raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              (scheme == "https" || scheme == "http"),
              let host = components.host, !host.isEmpty,
              let url = components.url else {
            return nil
        }
        return url
    }

    nonisolated static func healthCheckURL(for endpointURL: URL) -> URL {
        guard var components = URLComponents(url: endpointURL, resolvingAgainstBaseURL: false) else {
            return endpointURL
        }
        components.query = nil
        components.fragment = nil
        if let ingestRange = components.path.range(of: "/api/ingest") {
            let prefix = components.path[..<ingestRange.lowerBound]
            components.path = "\(prefix)/api/overview"
        }
        return components.url ?? endpointURL
    }

    nonisolated static func resolvedTags(series: String, machine: String, extra: [String] = []) -> [String] {
        var result: [String] = []
        var seen = Set<String>()

        func appendTag(_ raw: String) {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return }
            let key = trimmed.lowercased()
            if seen.insert(key).inserted {
                result.append(trimmed)
            }
        }

        appendTag("frame")
        appendTag(series)
        let machineTag = machine == defaultMachine ? "mac-m3-max" : machine
        appendTag(machineTag)
        for tag in extra {
            for piece in tag.split(separator: ",") {
                appendTag(String(piece))
            }
        }
        return result
    }

    nonisolated static func encodeHeaderNote(_ note: String) -> String? {
        let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        // Match JavaScript encodeURIComponent safe set so ASCII headers remain valid
        // and servers decoding with decodeURIComponent recover exact UTF-8 text.
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
        return trimmed.addingPercentEncoding(withAllowedCharacters: allowed) ?? trimmed
    }

    nonisolated static func buildUploadRequest(
        fileURL: URL,
        configuration: MediaPipelineConfiguration,
        title: String? = nil,
        notes: String? = nil,
        tags: [String] = []
    ) throws -> URLRequest {
        let rawEndpoint = configuration.endpointURLString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let baseURL = validatedEndpointURL(from: rawEndpoint),
              var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            throw MediaPipelineError.invalidEndpointURL(rawEndpoint)
        }

        var queryItems = components.queryItems ?? []
        let reservedKeys = Set(["filename", "sourceApp", "machine", "series", "courseDay", "title", "tags"])
        queryItems.removeAll { reservedKeys.contains($0.name) }

        queryItems.append(URLQueryItem(name: "filename", value: fileURL.lastPathComponent))
        queryItems.append(URLQueryItem(name: "sourceApp", value: configuration.sourceApp))
        queryItems.append(URLQueryItem(name: "machine", value: configuration.machine))

        let trimmedSeries = configuration.series.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedSeries.isEmpty {
            queryItems.append(URLQueryItem(name: "series", value: trimmedSeries))
        }

        let trimmedCourseDay = configuration.courseDay.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedCourseDay.isEmpty {
            queryItems.append(URLQueryItem(name: "courseDay", value: trimmedCourseDay))
        }

        if let title {
            let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmedTitle.isEmpty {
                queryItems.append(URLQueryItem(name: "title", value: trimmedTitle))
            }
        }

        let resolved = resolvedTags(series: trimmedSeries, machine: configuration.machine, extra: tags)
        if !resolved.isEmpty {
            queryItems.append(URLQueryItem(name: "tags", value: resolved.joined(separator: ",")))
        }

        components.queryItems = queryItems
        guard let uploadURL = components.url else {
            throw MediaPipelineError.invalidEndpointURL(rawEndpoint)
        }

        var request = URLRequest(url: uploadURL)
        request.httpMethod = "POST"
        request.timeoutInterval = 120
        request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        if let notes, let encoded = encodeHeaderNote(notes) {
            request.setValue(encoded, forHTTPHeaderField: "X-Ingest-Notes")
        }
        return request
    }

    nonisolated static func decodeUploadResponse(data: Data, statusCode: Int) throws -> MediaPipelineUploadResult {
        let payload = try? JSONDecoder().decode(IngestResponsePayload.self, from: data)

        guard (200...299).contains(statusCode) else {
            let message = payload?.error
                ?? payload?.message
                ?? String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
                ?? HTTPURLResponse.localizedString(forStatusCode: statusCode)
            throw MediaPipelineError.serverRejected(statusCode: statusCode, message: message)
        }

        guard let payload else {
            throw MediaPipelineError.invalidResponse
        }

        if payload.ok == false {
            let message = payload.error ?? payload.message ?? "Upload rejected by pipeline."
            throw MediaPipelineError.serverRejected(statusCode: statusCode, message: message)
        }

        return MediaPipelineUploadResult(
            recordId: payload.record?.id,
            clipCount: payload.record?.clips?.count ?? 0,
            draftedCount: payload.draftedCount ?? 0,
            statusCode: statusCode
        )
    }

    // MARK: - Network Execution (Off Main Actor)

    private nonisolated static func performUpload(
        fileURL: URL,
        request: URLRequest,
        session: URLSession
    ) async throws -> MediaPipelineUploadResult {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.upload(for: request, fromFile: fileURL)
        } catch {
            throw mapNetworkError(error)
        }

        guard let http = response as? HTTPURLResponse else {
            throw MediaPipelineError.invalidResponse
        }
        return try decodeUploadResponse(data: data, statusCode: http.statusCode)
    }

    private nonisolated static func performHealthCheck(
        url: URL,
        session: URLSession
    ) async -> MediaPipelineHealthStatus {
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = 8
        let started = Date()
        do {
            let (_, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                return .unreachable("Unexpected response from pipeline.")
            }
            let elapsedMs = max(1, Int((Date().timeIntervalSince(started) * 1000).rounded()))
            if (200...299).contains(http.statusCode) {
                return .reachable(latencyMs: elapsedMs)
            }
            return .unreachable("HTTP \(http.statusCode)")
        } catch {
            return .unreachable(mapNetworkError(error).localizedDescription)
        }
    }

    private nonisolated static func mapNetworkError(_ error: Error) -> MediaPipelineError {
        if let pipelineError = error as? MediaPipelineError {
            return pipelineError
        }
        if let urlError = error as? URLError {
            switch urlError.code {
            case .notConnectedToInternet, .networkConnectionLost:
                return .networkUnavailable("Offline — check your network or Tailscale connection.")
            case .cannotFindHost, .dnsLookupFailed:
                return .networkUnavailable("Pipeline host not found — verify Tailscale is connected.")
            case .cannotConnectToHost:
                return .networkUnavailable("Pipeline server isn’t reachable on that port.")
            case .timedOut:
                return .networkUnavailable("Pipeline request timed out.")
            case .serverCertificateUntrusted, .secureConnectionFailed:
                return .networkUnavailable("TLS certificate check failed for pipeline host.")
            default:
                return .networkUnavailable(urlError.localizedDescription)
            }
        }
        return .networkUnavailable(error.localizedDescription)
    }
}

private struct IngestResponsePayload: Decodable {
    struct RecordPayload: Decodable {
        let id: String?
        let clips: [AnyDecodable]?
    }

    let ok: Bool?
    let error: String?
    let message: String?
    let record: RecordPayload?
    let draftedCount: Int?
}

private struct AnyDecodable: Decodable {
    init(from decoder: Decoder) throws {
        if let container = try? decoder.singleValueContainer() {
            if container.decodeNil() { return }
            if (try? container.decode(Bool.self)) != nil { return }
            if (try? container.decode(Int.self)) != nil { return }
            if (try? container.decode(Double.self)) != nil { return }
            if (try? container.decode(String.self)) != nil { return }
        }
        if var array = try? decoder.unkeyedContainer() {
            while !array.isAtEnd {
                _ = try? array.decode(AnyDecodable.self)
            }
            return
        }
        if let keyed = try? decoder.container(keyedBy: DynamicCodingKey.self) {
            for key in keyed.allKeys {
                _ = try? keyed.decode(AnyDecodable.self, forKey: key)
            }
            return
        }
    }

    private struct DynamicCodingKey: CodingKey {
        var stringValue: String
        var intValue: Int?
        init?(stringValue: String) { self.stringValue = stringValue }
        init?(intValue: Int) { self.intValue = intValue; self.stringValue = "\(intValue)" }
    }
}

private extension String {
    var nonEmpty: String? {
        isEmpty ? nil : self
    }
}
