import AppKit
import AVFoundation
import SwiftUI

private let trimmerMint = Color(red: 0.43, green: 0.91, blue: 0.77)

@MainActor
final class VideoTrimmerModel: ObservableObject {
    enum DragEdge: Equatable {
        case start, end, playhead
    }

    @Published private(set) var item: CaptureItem
    @Published private(set) var originalItem: CaptureItem
    @Published var isTrimMode: Bool
    @Published private(set) var duration: TimeInterval
    @Published private(set) var currentTime: TimeInterval = 0
    @Published private(set) var isPlaying = false
    @Published private(set) var isMuted = false
    @Published private(set) var hasAudio = false
    @Published var trimRange: TrimRange
    @Published private(set) var filmstrip: [NSImage] = []
    @Published var activeDragEdge: DragEdge?
    @Published private(set) var isTrimming = false
    @Published private(set) var trimProgress: Double = 0
    @Published var trimError: String?
    @Published var isSaving = false
    @Published var isSaved = false
    @Published var savedPath: String?
    @Published var copiedFeedback = false
    @Published var pipelineState: MediaPipelineState = .idle
    @Published var pipelineNote = ""

    let player = AVPlayer()

    var onCopy: (() -> Void)?
    var onSave: (() -> Void)?
    var onShare: ((NSView) -> Void)?
    var onPipe: ((String?) -> Void)?
    var onApplyTrim: ((TrimmedVideoResult, Bool, Bool, String?) -> Void)?
    var onRevertOriginal: (() -> Void)?
    var onTrimmingStateChanged: ((Bool) -> Void)?
    var onCloseRequested: (() -> Void)?

    var hasTrimChanges: Bool {
        trimRange.isTrimmed(comparedTo: duration)
    }

    var canRevert: Bool {
        item.isTrimmed && item.url != originalItem.url
    }

    private var timeObserver: Any?
    private var endObserver: NSObjectProtocol?
    private var filmstripTask: Task<Void, Never>?
    private var metadataTask: Task<Void, Never>?
    private var trimTask: Task<Void, Never>?
    private var isSeeking = false
    private var pendingSeekTime: TimeInterval?

    init(item: CaptureItem, originalItem: CaptureItem, startTrimming: Bool) {
        self.item = item
        self.originalItem = originalItem
        self.isTrimMode = startTrimming
        let initialDuration = max(0, item.duration ?? 0)
        self.duration = initialDuration
        self.trimRange = TrimRange.full(duration: initialDuration)
        player.actionAtItemEnd = .pause
        configureTimeObserver()
        loadMedia(for: item, autoPlay: !startTrimming)
    }

    deinit {
        filmstripTask?.cancel()
        metadataTask?.cancel()
        trimTask?.cancel()
        if let endObserver {
            NotificationCenter.default.removeObserver(endObserver)
        }
    }

    func tearDown() {
        filmstripTask?.cancel()
        metadataTask?.cancel()
        trimTask?.cancel()
        player.pause()
        isPlaying = false
        if let timeObserver {
            player.removeTimeObserver(timeObserver)
            self.timeObserver = nil
        }
        if let endObserver {
            NotificationCenter.default.removeObserver(endObserver)
            self.endObserver = nil
        }
        player.replaceCurrentItem(with: nil)
    }

    func syncItem(_ updated: CaptureItem, original: CaptureItem) {
        let urlChanged = updated.url != item.url
        item = updated
        originalItem = original
        if urlChanged {
            loadMedia(for: updated, autoPlay: false)
        }
    }

    func syncSaveState(isSaving: Bool, isSaved: Bool, savedPath: String?) {
        self.isSaving = isSaving
        self.isSaved = isSaved
        self.savedPath = savedPath
    }

    func syncPipelineState(_ state: MediaPipelineState) {
        self.pipelineState = state
    }

    func enterTrimMode() {
        guard !isTrimMode else { return }
        pause()
        trimError = nil
        trimRange = TrimRange.full(duration: duration)
        withAnimation(.spring(response: 0.24, dampingFraction: 0.86)) {
            isTrimMode = true
        }
        if filmstrip.isEmpty {
            loadFilmstrip(for: item.url)
        }
    }

    func exitTrimMode() {
        guard isTrimMode, !isTrimming else { return }
        trimError = nil
        activeDragEdge = nil
        withAnimation(.spring(response: 0.22, dampingFraction: 0.88)) {
            isTrimMode = false
        }
    }

    func toggleTrimMode() {
        if isTrimMode { exitTrimMode() } else { enterTrimMode() }
    }

    func resetTrimRange() {
        guard !isTrimming else { return }
        trimRange = TrimRange.full(duration: duration)
        seek(to: 0)
    }

    func setInPointToCurrentTime() {
        guard !isTrimming, duration > 0 else { return }
        if !isTrimMode { enterTrimMode() }
        trimRange = trimRange.movingStart(to: currentTime, totalDuration: duration)
        seek(to: trimRange.start)
    }

    func setOutPointToCurrentTime() {
        guard !isTrimming, duration > 0 else { return }
        if !isTrimMode { enterTrimMode() }
        trimRange = trimRange.movingEnd(to: currentTime, totalDuration: duration)
        seek(to: trimRange.end)
    }

    func updateTrimStart(_ time: TimeInterval) {
        guard !isTrimming else { return }
        pause()
        trimRange = trimRange.movingStart(to: time, totalDuration: duration)
        seek(to: trimRange.start)
    }

    func updateTrimEnd(_ time: TimeInterval) {
        guard !isTrimming else { return }
        pause()
        trimRange = trimRange.movingEnd(to: time, totalDuration: duration)
        seek(to: trimRange.end)
    }

    func scrub(to time: TimeInterval) {
        guard duration > 0 else { return }
        let clamped = min(max(0, time), duration)
        pause()
        seek(to: clamped)
    }

    func step(by delta: TimeInterval) {
        guard duration > 0 else { return }
        pause()
        let lower = isTrimMode ? trimRange.start : 0
        let upper = isTrimMode ? trimRange.end : duration
        let target = min(max(lower, currentTime + delta), upper)
        seek(to: target)
    }

    func togglePlayback() {
        if isPlaying {
            pause()
        } else {
            play()
        }
    }

    func play() {
        guard duration > 0, !isTrimming else { return }
        if isTrimMode {
            let needsJump = currentTime < trimRange.start - 0.02 || currentTime >= trimRange.end - 0.04
            if needsJump {
                seek(to: trimRange.start) { [weak self] in
                    guard let self else { return }
                    self.player.play()
                    self.isPlaying = true
                }
                return
            }
        } else if currentTime >= max(0, duration - 0.05) {
            seek(to: 0) { [weak self] in
                guard let self else { return }
                self.player.play()
                self.isPlaying = true
            }
            return
        }
        player.play()
        isPlaying = true
    }

    func pause() {
        player.pause()
        isPlaying = false
    }

    func toggleMute() {
        isMuted.toggle()
        player.isMuted = isMuted
    }

    func performCopy() {
        onCopy?()
        copiedFeedback = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.6) { [weak self] in
            self?.copiedFeedback = false
        }
    }

    func performSaveOrTrimAndSave() {
        if isTrimMode && hasTrimChanges {
            performTrim(andSave: true, andPipe: false)
        } else {
            onSave?()
        }
    }

    func performPipeOrTrimAndPipe() {
        guard !pipelineState.isUploading, !isTrimming else { return }
        if isTrimMode && hasTrimChanges {
            performTrim(andSave: false, andPipe: true)
        } else {
            let trimmedNote = pipelineNote.trimmingCharacters(in: .whitespacesAndNewlines)
            onPipe?(trimmedNote.isEmpty ? nil : trimmedNote)
        }
    }

    func performTrim(andSave: Bool, andPipe: Bool = false) {
        guard !isTrimming, hasTrimChanges else {
            if andSave { onSave?() }
            if andPipe {
                let trimmedNote = pipelineNote.trimmingCharacters(in: .whitespacesAndNewlines)
                onPipe?(trimmedNote.isEmpty ? nil : trimmedNote)
            }
            return
        }
        pause()
        trimError = nil
        isTrimming = true
        trimProgress = 0
        onTrimmingStateChanged?(true)

        let sourceURL = item.url
        let chosenRange = trimRange.clamped(to: duration)
        let capturedNote = pipelineNote.trimmingCharacters(in: .whitespacesAndNewlines)
        let onProgress: @Sendable (Double) -> Void = { [weak self] progress in
            Task { @MainActor [weak self] in
                self?.trimProgress = progress
            }
        }
        trimTask?.cancel()
        trimTask = Task { [weak self] in
            do {
                let result = try await VideoTrimmer.trim(sourceURL: sourceURL, range: chosenRange, onProgress: onProgress)
                guard let self, !Task.isCancelled else { return }
                self.isTrimming = false
                self.trimProgress = 1
                self.onTrimmingStateChanged?(false)
                self.isTrimMode = false
                self.activeDragEdge = nil
                self.onApplyTrim?(result, andSave, andPipe, capturedNote.isEmpty ? nil : capturedNote)
            } catch is CancellationError {
                guard let self else { return }
                self.isTrimming = false
                self.onTrimmingStateChanged?(false)
            } catch {
                guard let self else { return }
                self.isTrimming = false
                self.onTrimmingStateChanged?(false)
                self.trimError = error.localizedDescription
            }
        }
    }

    func performRevertOriginal() {
        guard canRevert, !isTrimming else { return }
        pause()
        trimError = nil
        isTrimMode = false
        onRevertOriginal?()
    }

    func openExternally() {
        pause()
        NSWorkspace.shared.open(item.url)
    }

    private func loadMedia(for capture: CaptureItem, autoPlay: Bool) {
        pause()
        metadataTask?.cancel()
        filmstripTask?.cancel()
        filmstrip = []
        trimError = nil
        activeDragEdge = nil

        let asset = AVURLAsset(url: capture.url)
        let playerItem = AVPlayerItem(asset: asset)
        player.replaceCurrentItem(with: playerItem)
        player.isMuted = isMuted

        if let endObserver {
            NotificationCenter.default.removeObserver(endObserver)
        }
        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: playerItem,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if self.isTrimMode {
                    self.seek(to: self.trimRange.start) { [weak self] in
                        self?.player.play()
                    }
                } else {
                    self.isPlaying = false
                    self.currentTime = self.duration
                }
            }
        }

        let fallbackDuration = max(0, capture.duration ?? 0)
        duration = fallbackDuration
        currentTime = 0
        trimRange = TrimRange.full(duration: fallbackDuration)

        metadataTask = Task { [weak self] in
            let loadedDuration = (try? await asset.load(.duration).seconds) ?? fallbackDuration
            let audioTracks = (try? await asset.loadTracks(withMediaType: .audio)) ?? []
            guard let self, !Task.isCancelled else { return }
            let validDuration = loadedDuration.isFinite && loadedDuration > 0 ? loadedDuration : fallbackDuration
            self.duration = validDuration
            self.trimRange = TrimRange.full(duration: validDuration)
            self.hasAudio = !audioTracks.isEmpty
            self.loadFilmstrip(for: capture.url)
            if autoPlay && !self.isTrimMode && validDuration > 0 {
                self.play()
            }
        }
    }

    private func loadFilmstrip(for url: URL) {
        filmstripTask?.cancel()
        filmstripTask = Task { [weak self] in
            let frames = await VideoTrimmer.generateFilmstrip(for: url, frameCount: 12)
            guard let self, !Task.isCancelled else { return }
            self.filmstrip = frames
        }
    }

    private func configureTimeObserver() {
        let interval = CMTime(seconds: 1.0 / 30.0, preferredTimescale: 600)
        timeObserver = player.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] time in
            Task { @MainActor [weak self] in
                guard let self else { return }
                let seconds = time.seconds
                guard seconds.isFinite else { return }
                if !self.isSeeking {
                    self.currentTime = min(max(0, seconds), max(self.duration, seconds))
                }
                if self.isPlaying && self.isTrimMode && seconds >= self.trimRange.end - 0.02 {
                    self.seek(to: self.trimRange.start) { [weak self] in
                        guard let self, self.isPlaying else { return }
                        self.player.play()
                    }
                }
            }
        }
    }

    private func seek(to seconds: TimeInterval, completion: (() -> Void)? = nil) {
        let clamped = min(max(0, seconds), max(0, duration))
        currentTime = clamped
        if isSeeking {
            pendingSeekTime = clamped
            return
        }
        isSeeking = true
        let target = CMTime(seconds: clamped, preferredTimescale: 600)
        player.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.isSeeking = false
                if let next = self.pendingSeekTime {
                    self.pendingSeekTime = nil
                    self.seek(to: next, completion: completion)
                } else {
                    completion?()
                }
            }
        }
    }
}

@MainActor
final class VideoPreviewWindowController: NSObject, NSWindowDelegate {
    let captureID: UUID
    let model: VideoTrimmerModel
    let window: VideoPreviewWindow
    var onClosed: ((UUID) -> Void)?

    init(item: CaptureItem, originalItem: CaptureItem, screen: NSScreen?, startTrimming: Bool) {
        self.captureID = item.id
        self.model = VideoTrimmerModel(item: item, originalItem: originalItem, startTrimming: startTrimming)
        let frame = Self.initialWindowFrame(pixelSize: item.pixelSize, screen: screen)
        self.window = VideoPreviewWindow(
            contentRect: frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        super.init()
        configureWindow(frame: frame)
    }

    private func configureWindow(frame: NSRect) {
        window.title = "Frame Preview"
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.isMovableByWindowBackground = false
        window.isReleasedWhenClosed = false
        window.minSize = NSSize(width: 600, height: 460)
        window.backgroundColor = NSColor(calibratedRed: 0.055, green: 0.065, blue: 0.08, alpha: 1)
        window.appearance = NSAppearance(named: .darkAqua)
        window.sharingType = .none
        window.delegate = self
        window.contentView = NSHostingView(rootView: VideoPreviewView(model: model))
        window.setFrame(frame, display: false)

        window.onTogglePlay = { [weak self] in self?.model.togglePlayback() }
        window.onToggleTrim = { [weak self] in self?.model.toggleTrimMode() }
        window.onSetIn = { [weak self] in self?.model.setInPointToCurrentTime() }
        window.onSetOut = { [weak self] in self?.model.setOutPointToCurrentTime() }
        window.onStep = { [weak self] delta in self?.model.step(by: delta) }
        window.onCopy = { [weak self] in self?.model.performCopy() }
        window.onSave = { [weak self] in self?.model.performSaveOrTrimAndSave() }
        window.onPipe = { [weak self] in self?.model.performPipeOrTrimAndPipe() }
        window.onConfirm = { [weak self] in
            guard let self, self.model.isTrimMode, self.model.hasTrimChanges else { return false }
            self.model.performTrim(andSave: true)
            return true
        }
        window.onEscape = { [weak self] in
            guard let self else { return }
            if self.window.firstResponder is NSTextView {
                self.window.makeFirstResponder(nil)
            } else if self.model.isTrimMode {
                self.model.exitTrimMode()
            } else {
                self.window.performClose(nil)
            }
        }
        model.onCloseRequested = { [weak self] in self?.window.performClose(nil) }
    }

    func show(activateTrimMode: Bool) {
        if activateTrimMode {
            model.enterTrimMode()
        }
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
    }

    func hide() {
        model.pause()
        window.orderOut(nil)
    }

    func restore() {
        window.orderFrontRegardless()
    }

    func closeWindow() {
        model.tearDown()
        window.delegate = nil
        window.close()
    }

    func windowWillClose(_ notification: Notification) {
        model.tearDown()
        onClosed?(captureID)
    }

    private static func initialWindowFrame(pixelSize: CGSize, screen: NSScreen?) -> NSRect {
        let visible = (screen ?? NSScreen.main ?? NSScreen.screens.first)?.visibleFrame
            ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let aspect = pixelSize.width > 0 && pixelSize.height > 0 ? pixelSize.width / pixelSize.height : (16.0 / 9.0)
        let chromeHeight: CGFloat = 228
        let maxWidth = min(max(640, visible.width * 0.68), 1040)
        let maxHeight = min(max(500, visible.height * 0.76), 780)
        let availableVideoHeight = max(240, maxHeight - chromeHeight)
        let availableVideoWidth = max(480, maxWidth - 36)

        var videoWidth = availableVideoWidth
        var videoHeight = videoWidth / max(0.25, aspect)
        if videoHeight > availableVideoHeight {
            videoHeight = availableVideoHeight
            videoWidth = videoHeight * aspect
        }

        let width = min(maxWidth, max(640, videoWidth + 36))
        let height = min(maxHeight, max(488, videoHeight + chromeHeight))
        let origin = CGPoint(
            x: visible.midX - width / 2,
            y: visible.midY - height / 2
        )
        return NSRect(origin: origin, size: CGSize(width: width.rounded(), height: height.rounded()))
    }
}

@MainActor
final class VideoPreviewWindow: FrameWindow {
    var onTogglePlay: (() -> Void)?
    var onToggleTrim: (() -> Void)?
    var onSetIn: (() -> Void)?
    var onSetOut: (() -> Void)?
    var onStep: ((TimeInterval) -> Void)?
    var onCopy: (() -> Void)?
    var onSave: (() -> Void)?
    var onPipe: (() -> Void)?
    var onConfirm: (() -> Bool)?

    private var isEditingText: Bool {
        firstResponder is NSTextView
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let modifiers = event.modifierFlags.intersection(.deviceIndependentFlagsMask).subtracting(.capsLock)
        if modifiers == .command {
            switch event.charactersIgnoringModifiers?.lowercased() {
            case "t" where !isEditingText: onToggleTrim?(); return true
            case "c" where !isEditingText: onCopy?(); return true
            case "s": onSave?(); return true
            case "p": onPipe?(); return true
            case "w": performClose(nil); return true
            default: break
            }
        }
        return super.performKeyEquivalent(with: event)
    }

    override func keyDown(with event: NSEvent) {
        if isEditingText {
            super.keyDown(with: event)
            return
        }
        let modifiers = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            .subtracting([.capsLock, .numericPad, .function])
        switch event.keyCode {
        case 49 where modifiers.isEmpty: // Space
            onTogglePlay?()
            return
        case 123 where modifiers.isEmpty || modifiers == .shift: // Left arrow
            onStep?(modifiers == .shift ? -1.0 : -0.1)
            return
        case 124 where modifiers.isEmpty || modifiers == .shift: // Right arrow
            onStep?(modifiers == .shift ? 1.0 : 0.1)
            return
        case 36 where modifiers.isEmpty: // Return
            if onConfirm?() == true { return }
        default:
            break
        }
        if modifiers.isEmpty, let key = event.charactersIgnoringModifiers?.lowercased() {
            switch key {
            case "t": onToggleTrim?(); return
            case "i": onSetIn?(); return
            case "o": onSetOut?(); return
            default: break
            }
        }
        super.keyDown(with: event)
    }
}

private struct VideoPreviewView: View {
    @ObservedObject var model: VideoTrimmerModel

    var body: some View {
        VStack(spacing: 0) {
            topBar
            videoStage
            bottomDock
        }
        .background(
            LinearGradient(
                colors: [Color(red: 0.072, green: 0.086, blue: 0.102),
                         Color(red: 0.045, green: 0.052, blue: 0.064)],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
        )
        .preferredColorScheme(.dark)
    }

    private var topBar: some View {
        HStack(spacing: 10) {
            HStack(spacing: 8) {
                HStack(spacing: 5) {
                    Image(systemName: model.item.isTrimmed ? "scissors" : "record.circle")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(trimmerMint)
                    Text(model.item.isTrimmed ? "TRIMMED" : "RECORDING")
                        .font(.system(size: 10, weight: .semibold))
                        .tracking(1.2)
                        .foregroundStyle(.white)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(Color.white.opacity(0.06))
                .clipShape(Capsule())

                Text("\(Int(model.item.pixelSize.width)) × \(Int(model.item.pixelSize.height))  ·  \(VideoTrimmer.formatTime(model.duration, includeTenths: true))")
                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(.secondary)

                if model.canRevert {
                    Button(action: model.performRevertOriginal) {
                        Label("Revert", systemImage: "arrow.uturn.backward")
                            .font(.system(size: 11, weight: .medium))
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Color.white.opacity(0.07))
                            .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
                    .disabled(model.isTrimming)
                    .help("Restore the original untrimmed recording")
                }
            }
            .padding(.leading, 72)

            Spacer(minLength: 8)

            HStack(spacing: 7) {
                toolbarButton(
                    title: model.copiedFeedback ? "Copied" : "Copy",
                    symbol: model.copiedFeedback ? "checkmark" : "doc.on.doc",
                    tint: model.copiedFeedback ? trimmerMint : .white,
                    helpText: "Copy video (⌘C)",
                    action: model.performCopy
                )

                ShareAnchorButton { anchor in
                    model.onShare?(anchor)
                }

                toolbarButton(
                    title: model.isSaving ? "Saving…" : (model.isSaved ? "Saved" : "Save"),
                    symbol: model.isSaved ? "checkmark.circle.fill" : "square.and.arrow.down",
                    tint: model.isSaved ? trimmerMint : .white,
                    helpText: model.savedPath.map { "Saved to \($0) — click to show in Finder" } ?? "Save to your default folder (⌘S)",
                    disabled: model.isSaving || model.isTrimming,
                    action: {
                        if model.isSaved, let path = model.savedPath {
                            NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
                        } else {
                            model.onSave?()
                        }
                    }
                )

                toolbarButton(
                    title: pipelineToolbarTitle,
                    symbol: pipelineToolbarSymbol,
                    tint: pipelineToolbarTint,
                    helpText: pipelineToolbarHelp,
                    disabled: model.pipelineState.isUploading || model.isTrimming,
                    action: model.performPipeOrTrimAndPipe
                )

                Button(action: model.openExternally) {
                    Image(systemName: "arrow.up.forward.app")
                        .font(.system(size: 12, weight: .medium))
                        .frame(width: 28, height: 26)
                        .background(Color.white.opacity(0.07))
                        .clipShape(RoundedRectangle(cornerRadius: 7))
                }
                .buttonStyle(.plain)
                .foregroundStyle(.secondary)
                .help("Open in default player")
            }
            .padding(.trailing, 14)
        }
        .frame(height: 46)
    }

    private var videoStage: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 12)
                .fill(Color.black.opacity(0.55))
                .overlay(
                    RoundedRectangle(cornerRadius: 12)
                        .stroke(Color.white.opacity(0.08), lineWidth: 1)
                )

            PlayerLayerView(player: model.player)
                .clipShape(RoundedRectangle(cornerRadius: 11))
                .padding(1)
                .contentShape(Rectangle())
                .onTapGesture {
                    model.togglePlayback()
                }

            if !model.isPlaying && model.activeDragEdge == nil && !model.isTrimming {
                Button(action: model.togglePlayback) {
                    ZStack {
                        Circle()
                            .fill(Color.black.opacity(0.58))
                            .frame(width: 54, height: 54)
                            .overlay(Circle().stroke(Color.white.opacity(0.18), lineWidth: 1))
                        Image(systemName: "play.fill")
                            .font(.system(size: 20, weight: .semibold))
                            .foregroundStyle(.white)
                            .offset(x: 2)
                    }
                }
                .buttonStyle(.plain)
                .transition(.opacity.combined(with: .scale(scale: 0.92)))
                .accessibilityLabel("Play recording")
            }

            if model.isTrimming {
                VStack(spacing: 10) {
                    ProgressView(value: model.trimProgress)
                        .progressViewStyle(.linear)
                        .tint(trimmerMint)
                        .frame(width: 180)
                    Text("Trimming video… \(Int((model.trimProgress * 100).rounded()))%")
                        .font(.system(size: 12, weight: .medium, design: .monospaced))
                        .monospacedDigit()
                        .foregroundStyle(.white)
                }
                .padding(.horizontal, 22)
                .padding(.vertical, 16)
                .background(.ultraThinMaterial)
                .clipShape(RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color.white.opacity(0.14)))
            }
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 12)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var bottomDock: some View {
        VStack(spacing: 10) {
            if let error = model.trimError {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.orange)
                    Text(error)
                        .font(.system(size: 11))
                        .foregroundStyle(.orange)
                        .lineLimit(2)
                    Spacer()
                    Button { model.trimError = nil } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 10, weight: .semibold))
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(Color.orange.opacity(0.12))
                .clipShape(RoundedRectangle(cornerRadius: 8))
            }

            if let pipelineError = model.pipelineState.errorMessage {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.orange)
                    Text(pipelineError)
                        .font(.system(size: 11))
                        .foregroundStyle(.orange)
                        .lineLimit(2)
                    Spacer()
                    Button("Retry", action: model.performPipeOrTrimAndPipe)
                        .buttonStyle(.plain)
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Color.orange.opacity(0.35))
                        .clipShape(Capsule())
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(Color.orange.opacity(0.12))
                .clipShape(RoundedRectangle(cornerRadius: 8))
            }

            if model.isTrimMode {
                trimControls
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            } else {
                playbackControls
                    .transition(.opacity)
            }

            pipelineBar
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 13)
        .background(Color.white.opacity(0.035))
        .overlay(alignment: .top) {
            Color.white.opacity(0.08).frame(height: 1)
        }
    }

    private var pipelineToolbarTitle: String {
        switch model.pipelineState {
        case .idle:
            return model.isTrimMode && model.hasTrimChanges ? "Trim & Pipe" : "Pipe"
        case .uploading:
            return "Piping…"
        case .sent(let result):
            return result.badgeSummary
        case .failed:
            return "Retry"
        }
    }

    private var pipelineToolbarSymbol: String {
        switch model.pipelineState {
        case .idle:
            return "paperplane"
        case .uploading:
            return "arrow.up.circle"
        case .sent:
            return "checkmark.circle.fill"
        case .failed:
            return "exclamationmark.arrow.circlepath"
        }
    }

    private var pipelineToolbarTint: Color {
        switch model.pipelineState {
        case .idle:
            return .white
        case .uploading, .sent:
            return trimmerMint
        case .failed:
            return .orange
        }
    }

    private var pipelineToolbarHelp: String {
        switch model.pipelineState {
        case .idle:
            return model.isTrimMode && model.hasTrimChanges
                ? "Trim clip and send to media pipeline (⌘P)"
                : "Send clip to media pipeline (⌘P)"
        case .uploading:
            return "Uploading clip to media pipeline…"
        case .sent(let result):
            return "\(result.badgeSummary) — click to send again (⌘P)"
        case .failed(let message):
            return "Pipeline upload failed: \(message) — click to retry (⌘P)"
        }
    }

    private var pipelineBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "text.bubble")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(.secondary)

            TextField("Optional context note for pipeline (topic, takeaway…)", text: $model.pipelineNote)
                .textFieldStyle(.plain)
                .font(.system(size: 11.5))
                .foregroundStyle(.white)
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(Color.white.opacity(0.055))
                .clipShape(RoundedRectangle(cornerRadius: 7))
                .overlay(RoundedRectangle(cornerRadius: 7).stroke(Color.white.opacity(0.09)))
                .onSubmit { model.performPipeOrTrimAndPipe() }

            if case .uploading = model.pipelineState {
                HStack(spacing: 5) {
                    ProgressView().controlSize(.mini)
                    Text("Piping…")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(trimmerMint)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(trimmerMint.opacity(0.12))
                .clipShape(Capsule())
            } else if case .sent(let result) = model.pipelineState {
                HStack(spacing: 4) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 10, weight: .semibold))
                    Text(result.badgeSummary)
                        .font(.system(size: 10.5, weight: .medium))
                }
                .foregroundStyle(trimmerMint)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(trimmerMint.opacity(0.12))
                .clipShape(Capsule())
            }

            Button(action: model.performPipeOrTrimAndPipe) {
                HStack(spacing: 5) {
                    Image(systemName: pipelineToolbarSymbol)
                        .font(.system(size: 10.5, weight: .semibold))
                    Text(model.isTrimMode && model.hasTrimChanges
                         ? "Trim & Pipe"
                         : (model.pipelineState.errorMessage != nil ? "Retry Pipeline" : "Send to Pipeline"))
                        .font(.system(size: 11, weight: .semibold))
                }
                .foregroundStyle(model.pipelineState.errorMessage != nil ? Color.orange : trimmerMint)
                .padding(.horizontal, 10)
                .frame(height: 26)
                .background(
                    (model.pipelineState.errorMessage != nil ? Color.orange : trimmerMint).opacity(0.13)
                )
                .clipShape(RoundedRectangle(cornerRadius: 7))
                .overlay(
                    RoundedRectangle(cornerRadius: 7)
                        .stroke((model.pipelineState.errorMessage != nil ? Color.orange : trimmerMint).opacity(0.32))
                )
            }
            .buttonStyle(.plain)
            .disabled(model.pipelineState.isUploading || model.isTrimming)
            .help(pipelineToolbarHelp)
        }
        .padding(.top, 2)
    }

    private var playbackControls: some View {
        HStack(spacing: 12) {
            Button(action: model.togglePlayback) {
                Image(systemName: model.isPlaying ? "pause.fill" : "play.fill")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 30, height: 30)
                    .background(Color.white.opacity(0.09))
                    .clipShape(Circle())
            }
            .buttonStyle(.plain)
            .help("Play or pause (Space)")
            .accessibilityLabel(model.isPlaying ? "Pause" : "Play")

            Text(VideoTrimmer.formatTime(model.currentTime, includeTenths: true))
                .font(.system(size: 11, weight: .medium, design: .monospaced))
                .monospacedDigit()
                .foregroundStyle(.secondary)
                .frame(minWidth: 44, alignment: .trailing)

            PlaybackScrubber(
                currentTime: model.currentTime,
                duration: model.duration,
                onScrub: { model.scrub(to: $0) }
            )
            .frame(height: 22)

            Text(VideoTrimmer.formatTime(model.duration, includeTenths: true))
                .font(.system(size: 11, weight: .medium, design: .monospaced))
                .monospacedDigit()
                .foregroundStyle(.tertiary)
                .frame(minWidth: 44, alignment: .leading)

            if model.hasAudio {
                Button(action: model.toggleMute) {
                    Image(systemName: model.isMuted ? "speaker.slash.fill" : "speaker.wave.2.fill")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(model.isMuted ? Color.secondary : Color.white)
                        .frame(width: 28, height: 28)
                        .background(Color.white.opacity(0.07))
                        .clipShape(RoundedRectangle(cornerRadius: 7))
                }
                .buttonStyle(.plain)
                .help(model.isMuted ? "Unmute" : "Mute")
            }

            Button(action: model.enterTrimMode) {
                HStack(spacing: 6) {
                    Image(systemName: "scissors")
                        .font(.system(size: 12, weight: .semibold))
                    Text("Trim")
                        .font(.system(size: 12, weight: .semibold))
                }
                .foregroundStyle(Color(red: 0.04, green: 0.09, blue: 0.08))
                .padding(.horizontal, 13)
                .frame(height: 30)
                .background(trimmerMint)
                .clipShape(RoundedRectangle(cornerRadius: 8))
            }
            .buttonStyle(.plain)
            .help("Pull up the trim bar (⌘T)")
            .accessibilityLabel("Trim video")
        }
    }

    private var trimControls: some View {
        VStack(spacing: 11) {
            HStack(spacing: 10) {
                HStack(spacing: 5) {
                    Image(systemName: "scissors")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(trimmerMint)
                    Text("TRIM")
                        .font(.system(size: 10, weight: .bold))
                        .tracking(1.3)
                        .foregroundStyle(trimmerMint)
                }

                HStack(spacing: 6) {
                    Text(VideoTrimmer.formatTime(model.trimRange.start, includeTenths: true))
                        .foregroundStyle(.white)
                    Text("→")
                        .foregroundStyle(.tertiary)
                    Text(VideoTrimmer.formatTime(model.trimRange.end, includeTenths: true))
                        .foregroundStyle(.white)
                }
                .font(.system(size: 11, weight: .medium, design: .monospaced))
                .monospacedDigit()

                Text(VideoTrimmer.formatTime(model.trimRange.duration, includeTenths: true))
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(Color(red: 0.04, green: 0.09, blue: 0.08))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(trimmerMint)
                    .clipShape(Capsule())

                Spacer(minLength: 8)

                HStack(spacing: 6) {
                    microButton("Set In", shortcut: "I", action: model.setInPointToCurrentTime)
                    microButton("Set Out", shortcut: "O", action: model.setOutPointToCurrentTime)
                    if model.hasTrimChanges {
                        Button("Reset", action: model.resetTrimRange)
                            .buttonStyle(.plain)
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 3)
                            .background(Color.white.opacity(0.06))
                            .clipShape(RoundedRectangle(cornerRadius: 5))
                            .disabled(model.isTrimming)
                    }
                }
            }

            FilmstripTrimBar(
                frames: model.filmstrip,
                duration: model.duration,
                currentTime: model.currentTime,
                trimRange: model.trimRange,
                activeDragEdge: $model.activeDragEdge,
                onChangeStart: { model.updateTrimStart($0) },
                onChangeEnd: { model.updateTrimEnd($0) },
                onScrub: { model.scrub(to: $0) }
            )
            .frame(height: 54)
            .disabled(model.isTrimming)

            HStack(spacing: 10) {
                Button(action: model.togglePlayback) {
                    HStack(spacing: 5) {
                        Image(systemName: model.isPlaying ? "pause.fill" : "play.fill")
                            .font(.system(size: 11, weight: .semibold))
                        Text(model.isPlaying ? "Pause" : "Preview")
                            .font(.system(size: 11, weight: .medium))
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 10)
                    .frame(height: 29)
                    .background(Color.white.opacity(0.08))
                    .clipShape(RoundedRectangle(cornerRadius: 7))
                }
                .buttonStyle(.plain)
                .disabled(model.isTrimming)
                .help("Preview trimmed clip (Space)")

                Text("Drag handles or press I / O")
                    .font(.system(size: 10))
                    .foregroundStyle(.tertiary)
                    .lineLimit(1)

                Spacer(minLength: 8)

                Button("Cancel", action: model.exitTrimMode)
                    .buttonStyle(.plain)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 10)
                    .frame(height: 29)
                    .background(Color.white.opacity(0.06))
                    .clipShape(RoundedRectangle(cornerRadius: 7))
                    .disabled(model.isTrimming)
                    .help("Exit trim mode (Esc)")

                Button {
                    model.performTrim(andSave: false)
                } label: {
                    Text("Apply Trim")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(model.hasTrimChanges ? Color.white : Color.secondary)
                        .padding(.horizontal, 11)
                        .frame(height: 29)
                        .background(Color.white.opacity(model.hasTrimChanges ? 0.12 : 0.05))
                        .clipShape(RoundedRectangle(cornerRadius: 7))
                }
                .buttonStyle(.plain)
                .disabled(!model.hasTrimChanges || model.isTrimming)
                .help("Trim video and update the preview card for Copy or Drag")

                Button {
                    model.performSaveOrTrimAndSave()
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: model.hasTrimChanges ? "scissors" : "square.and.arrow.down")
                            .font(.system(size: 11, weight: .semibold))
                        Text(model.hasTrimChanges ? "Trim & Save" : (model.isSaved ? "Saved" : "Save"))
                            .font(.system(size: 12, weight: .semibold))
                    }
                    .foregroundStyle(Color(red: 0.04, green: 0.09, blue: 0.08))
                    .padding(.horizontal, 14)
                    .frame(height: 29)
                    .background(trimmerMint)
                    .clipShape(RoundedRectangle(cornerRadius: 7))
                }
                .buttonStyle(.plain)
                .disabled(model.isTrimming || model.isSaving)
                .help(model.hasTrimChanges ? "Trim video and save to your default folder (⌘S)" : "Save video to your default folder (⌘S)")
            }
        }
    }

    private func microButton(_ title: String, shortcut: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Text(title)
                    .font(.system(size: 10, weight: .medium))
                Text(shortcut)
                    .font(.system(size: 9, weight: .semibold, design: .monospaced))
                    .foregroundStyle(.tertiary)
            }
            .foregroundStyle(.secondary)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(Color.white.opacity(0.06))
            .clipShape(RoundedRectangle(cornerRadius: 5))
        }
        .buttonStyle(.plain)
        .disabled(model.isTrimming)
    }

    private func toolbarButton(title: String, symbol: String, tint: Color, helpText: String,
                               disabled: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Image(systemName: symbol)
                    .font(.system(size: 11, weight: .medium))
                Text(title)
                    .font(.system(size: 11, weight: .medium))
            }
            .foregroundStyle(tint)
            .padding(.horizontal, 10)
            .frame(height: 26)
            .background(Color.white.opacity(0.08))
            .clipShape(RoundedRectangle(cornerRadius: 7))
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .help(helpText)
    }
}

private struct PlaybackScrubber: View {
    let currentTime: TimeInterval
    let duration: TimeInterval
    let onScrub: (TimeInterval) -> Void

    var body: some View {
        GeometryReader { proxy in
            let width = max(1, proxy.size.width)
            let progress = duration > 0 ? min(max(currentTime / duration, 0), 1) : 0
            ZStack(alignment: .leading) {
                Capsule()
                    .fill(Color.white.opacity(0.14))
                    .frame(height: 4)
                Capsule()
                    .fill(trimmerMint)
                    .frame(width: max(0, width * progress), height: 4)
                Circle()
                    .fill(Color.white)
                    .frame(width: 11, height: 11)
                    .shadow(color: .black.opacity(0.45), radius: 2, y: 1)
                    .offset(x: max(0, min(width - 11, width * progress - 5.5)))
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { value in
                        guard duration > 0 else { return }
                        let fraction = min(max(value.location.x / width, 0), 1)
                        onScrub(duration * fraction)
                    }
            )
        }
    }
}

private struct FilmstripTrimBar: View {
    let frames: [NSImage]
    let duration: TimeInterval
    let currentTime: TimeInterval
    let trimRange: TrimRange
    @Binding var activeDragEdge: VideoTrimmerModel.DragEdge?
    let onChangeStart: (TimeInterval) -> Void
    let onChangeEnd: (TimeInterval) -> Void
    let onScrub: (TimeInterval) -> Void

    private let handleWidth: CGFloat = 14
    @State private var dragAnchorEdgeX: CGFloat?

    var body: some View {
        GeometryReader { proxy in
            let width = max(handleWidth * 2 + 1, proxy.size.width)
            let height = proxy.size.height
            let trackWidth = max(1, width - handleWidth * 2)
            let safeDuration = max(0.001, duration)
            let startFraction = duration > 0 ? min(max(trimRange.start / safeDuration, 0), 1) : 0
            let endFraction = duration > 0 ? min(max(trimRange.end / safeDuration, 0), 1) : 1
            let playheadFraction = duration > 0 ? min(max(currentTime / safeDuration, 0), 1) : 0

            let startX = handleWidth + startFraction * trackWidth
            let endX = handleWidth + endFraction * trackWidth
            let playheadX = handleWidth + playheadFraction * trackWidth

            ZStack(alignment: .topLeading) {
                // Filmstrip background thumbnails
                filmstripTrack(width: trackWidth, height: height)
                    .frame(width: trackWidth, height: height)
                    .offset(x: handleWidth)
                    .clipShape(RoundedRectangle(cornerRadius: 6))
                    .allowsHitTesting(false)

                // Dimmed excluded left region
                Rectangle()
                    .fill(Color.black.opacity(0.66))
                    .frame(width: max(0, startX - handleWidth), height: height)
                    .offset(x: handleWidth)
                    .allowsHitTesting(false)

                // Dimmed excluded right region
                Rectangle()
                    .fill(Color.black.opacity(0.66))
                    .frame(width: max(0, (width - handleWidth) - endX), height: height)
                    .offset(x: endX)
                    .allowsHitTesting(false)

                // Top & bottom mint selection rails
                VStack(spacing: 0) {
                    Rectangle().fill(trimmerMint).frame(height: 3)
                    Spacer(minLength: 0)
                    Rectangle().fill(trimmerMint).frame(height: 3)
                }
                .frame(width: max(0, endX - startX), height: height)
                .offset(x: startX)
                .allowsHitTesting(false)

                // White playhead needle
                ZStack {
                    Capsule()
                        .fill(Color.black.opacity(0.45))
                        .frame(width: 5, height: height + 4)
                    Capsule()
                        .fill(Color.white)
                        .frame(width: 2.5, height: height + 2)
                }
                .position(x: playheadX, y: height / 2)
                .allowsHitTesting(false)

                // Left trim handle
                trimHandle(isLeft: true, isActive: activeDragEdge == .start)
                    .frame(width: handleWidth, height: height)
                    .offset(x: startX - handleWidth)
                    .allowsHitTesting(false)

                // Right trim handle
                trimHandle(isLeft: false, isActive: activeDragEdge == .end)
                    .frame(width: handleWidth, height: height)
                    .offset(x: endX)
                    .allowsHitTesting(false)

                // Live floating time pill while dragging
                if let edge = activeDragEdge {
                    let pillTime: TimeInterval = {
                        switch edge {
                        case .start: return trimRange.start
                        case .end: return trimRange.end
                        case .playhead: return currentTime
                        }
                    }()
                    let pillX: CGFloat = {
                        switch edge {
                        case .start: return startX
                        case .end: return endX
                        case .playhead: return playheadX
                        }
                    }()
                    Text(VideoTrimmer.formatTime(pillTime, includeTenths: true))
                        .font(.system(size: 10, weight: .semibold, design: .monospaced))
                        .monospacedDigit()
                        .foregroundStyle(.white)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(Color.black.opacity(0.85))
                        .clipShape(Capsule())
                        .overlay(Capsule().stroke(trimmerMint.opacity(0.6), lineWidth: 1))
                        .position(x: min(max(30, pillX), width - 30), y: -12)
                        .allowsHitTesting(false)
                }
            }
            .frame(width: width, height: height, alignment: .topLeading)
            .contentShape(Rectangle())
            .onContinuousHover { phase in
                switch phase {
                case .active(let location):
                    let overStart = location.x >= startX - handleWidth - 8 && location.x <= startX + 8
                    let overEnd = location.x >= endX - 8 && location.x <= endX + handleWidth + 8
                    if overStart || overEnd {
                        NSCursor.resizeLeftRight.set()
                    } else {
                        NSCursor.arrow.set()
                    }
                case .ended:
                    NSCursor.arrow.set()
                }
            }
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { value in
                        guard duration > 0 else { return }
                        if activeDragEdge == nil {
                            let x0 = value.startLocation.x
                            let nearStart = x0 >= startX - handleWidth - 10 && x0 <= startX + 8
                            let nearEnd = x0 >= endX - 8 && x0 <= endX + handleWidth + 10
                            if nearStart && nearEnd {
                                let startCenter = startX - handleWidth / 2
                                let endCenter = endX + handleWidth / 2
                                if abs(x0 - startCenter) <= abs(x0 - endCenter) {
                                    activeDragEdge = .start
                                    dragAnchorEdgeX = startX
                                } else {
                                    activeDragEdge = .end
                                    dragAnchorEdgeX = endX
                                }
                            } else if nearStart {
                                activeDragEdge = .start
                                dragAnchorEdgeX = startX
                            } else if nearEnd {
                                activeDragEdge = .end
                                dragAnchorEdgeX = endX
                            } else {
                                activeDragEdge = .playhead
                                dragAnchorEdgeX = nil
                            }
                        }

                        switch activeDragEdge {
                        case .start:
                            let anchor = dragAnchorEdgeX ?? startX
                            let nextEdgeX = anchor + value.translation.width
                            let fraction = min(max((nextEdgeX - handleWidth) / trackWidth, 0), 1)
                            onChangeStart(duration * fraction)
                        case .end:
                            let anchor = dragAnchorEdgeX ?? endX
                            let nextEdgeX = anchor + value.translation.width
                            let fraction = min(max((nextEdgeX - handleWidth) / trackWidth, 0), 1)
                            onChangeEnd(duration * fraction)
                        case .playhead, .none:
                            let fraction = min(max((value.location.x - handleWidth) / trackWidth, 0), 1)
                            onScrub(duration * fraction)
                        }
                    }
                    .onEnded { _ in
                        dragAnchorEdgeX = nil
                        activeDragEdge = nil
                    }
            )
            .onDisappear { NSCursor.arrow.set() }
            .background(
                RoundedRectangle(cornerRadius: 7)
                    .fill(Color.black.opacity(0.45))
                    .overlay(RoundedRectangle(cornerRadius: 7).stroke(Color.white.opacity(0.08)))
            )
        }
    }

    @ViewBuilder
    private func filmstripTrack(width: CGFloat, height: CGFloat) -> some View {
        if frames.isEmpty {
            HStack(spacing: 1) {
                ForEach(0..<10, id: \.self) { _ in
                    Rectangle()
                        .fill(Color.white.opacity(0.05))
                }
            }
        } else {
            HStack(spacing: 0) {
                let tileWidth = width / CGFloat(frames.count)
                ForEach(Array(frames.enumerated()), id: \.offset) { _, image in
                    Image(nsImage: image)
                        .resizable()
                        .aspectRatio(contentMode: .fill)
                        .frame(width: tileWidth, height: height)
                        .clipped()
                }
            }
        }
    }

    private func trimHandle(isLeft: Bool, isActive: Bool) -> some View {
        UnevenRoundedRectangle(
            topLeadingRadius: isLeft ? 6 : 0,
            bottomLeadingRadius: isLeft ? 6 : 0,
            bottomTrailingRadius: isLeft ? 0 : 6,
            topTrailingRadius: isLeft ? 0 : 6
        )
        .fill(isActive ? Color.white : trimmerMint)
        .overlay {
            Capsule()
                .fill(Color(red: 0.04, green: 0.09, blue: 0.08).opacity(0.85))
                .frame(width: 2.5, height: 18)
        }
        .shadow(color: .black.opacity(0.35), radius: 2)
    }
}

private struct PlayerLayerView: NSViewRepresentable {
    let player: AVPlayer

    func makeNSView(context: Context) -> PlayerContainerNSView {
        let view = PlayerContainerNSView()
        view.player = player
        return view
    }

    func updateNSView(_ nsView: PlayerContainerNSView, context: Context) {
        if nsView.player !== player {
            nsView.player = player
        }
    }
}

private final class PlayerContainerNSView: NSView {
    private let playerLayer = AVPlayerLayer()

    var player: AVPlayer? {
        get { playerLayer.player }
        set { playerLayer.player = newValue }
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        playerLayer.videoGravity = .resizeAspect
        layer?.addSublayer(playerLayer)
    }

    required init?(coder: NSCoder) { nil }

    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        playerLayer.frame = bounds
        CATransaction.commit()
    }
}

private struct ShareAnchorButton: NSViewRepresentable {
    let onShare: (NSView) -> Void

    func makeNSView(context: Context) -> ShareTriggerButton {
        let button = ShareTriggerButton()
        button.onTrigger = onShare
        return button
    }

    func updateNSView(_ nsView: ShareTriggerButton, context: Context) {
        nsView.onTrigger = onShare
    }
}

private final class ShareTriggerButton: NSButton {
    var onTrigger: ((NSView) -> Void)?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        title = "Share"
        image = NSImage(systemSymbolName: "square.and.arrow.up", accessibilityDescription: "Share")
        imagePosition = .imageLeading
        imageHugsTitle = true
        font = .systemFont(ofSize: 11, weight: .medium)
        bezelStyle = .rounded
        isBordered = false
        contentTintColor = .white
        wantsLayer = true
        layer?.cornerRadius = 7
        layer?.backgroundColor = NSColor.white.withAlphaComponent(0.08).cgColor
        toolTip = "Open the macOS share menu"
        target = self
        action = #selector(trigger)
        focusRingType = .none
    }

    required init?(coder: NSCoder) { nil }

    override var intrinsicContentSize: NSSize {
        NSSize(width: 68, height: 26)
    }

    @objc private func trigger() {
        onTrigger?(self)
    }
}
