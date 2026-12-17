import Foundation
import Combine

/// Which bottom corner of each display the capture thumbnail stack sits in.
enum PreviewSide: String, CaseIterable, Identifiable, Sendable {
    case left, right

    var id: String { rawValue }
    var title: String { self == .left ? "Left" : "Right" }
    var cornerDescription: String { self == .left ? "bottom-left" : "bottom-right" }
}

@MainActor
final class CaptureSettings: ObservableObject {
    static let shared = CaptureSettings()
    static let defaultSaveDirectory = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Pictures/Frame", isDirectory: true)

    @Published private(set) var saveDirectory: URL
    @Published var previewSide: PreviewSide {
        didSet { defaults.set(previewSide.rawValue, forKey: Self.previewSideKey) }
    }
    private let defaults: UserDefaults
    private static let saveDirectoryKey = "saveDirectoryPath"
    private static let previewSideKey = "previewSide"

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        if let path = defaults.string(forKey: Self.saveDirectoryKey), !path.isEmpty, path.hasPrefix("/") {
            saveDirectory = Self.normalizedDirectory(URL(fileURLWithPath: path, isDirectory: true))
        } else {
            saveDirectory = Self.defaultSaveDirectory
        }
        previewSide = defaults.string(forKey: Self.previewSideKey).flatMap(PreviewSide.init(rawValue:)) ?? .left
    }

    func setSaveDirectory(_ url: URL) {
        guard url.isFileURL else { return }
        let directory = Self.normalizedDirectory(url)
        saveDirectory = directory
        defaults.set(directory.path, forKey: Self.saveDirectoryKey)
    }

    private static func normalizedDirectory(_ url: URL) -> URL {
        URL(fileURLWithPath: url.standardizedFileURL.path, isDirectory: true)
    }
}
