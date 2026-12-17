import AppKit
import Combine

@MainActor
final class PreviewController {
    var onOpenSettings: (() -> Void)?
    var onQuitRequested: (() -> Void)?
    var onSaveFinished: ((Error?) -> Void)?
    var onTrimmingChanged: (() -> Void)?
    var isSaving: Bool { !savingItems.isEmpty }
    var isTrimming: Bool { !trimmingItems.isEmpty }
    var captureItems: [CaptureItem] { entries.map(\.item) }
    private(set) var isHiddenForCapture = false

    @MainActor private final class Entry {
        var item: CaptureItem
        let originalItem: CaptureItem
        let content: PreviewContentView
        var displayID: CGDirectDisplayID
        var savedDirectory: URL?
        var savedURL: URL?
        var sharePicker: NSSharingServicePicker?
        var pipelineStates: [URL: MediaPipelineState] = [:]
        var currentPipelineState: MediaPipelineState {
            pipelineStates[item.url] ?? .idle
        }
        init(item: CaptureItem, displayID: CGDirectDisplayID) {
            self.item = item
            self.originalItem = item
            self.displayID = displayID
            content = PreviewContentView(item: item)
        }
    }

    @MainActor private final class Shelf {
        let panel: CapturePreviewPanel
        let scrollView: NSScrollView
        let document: NSView
        init(panel: CapturePreviewPanel) {
            self.panel = panel
            scrollView = NSScrollView(frame: .zero)
            scrollView.drawsBackground = false
            scrollView.borderType = .noBorder
            scrollView.hasVerticalScroller = true
            scrollView.hasHorizontalScroller = false
            scrollView.autohidesScrollers = true
            scrollView.scrollerStyle = .overlay
            scrollView.verticalScrollElasticity = .automatic
            scrollView.contentView.drawsBackground = false
            document = NSView(frame: .zero) // Unflipped: newest card sits at y = 0.
            scrollView.documentView = document
            panel.contentView = scrollView
        }
    }

    private let settings: CaptureSettings
    private let pipeline: MediaPipelineClient
    private let presentsWindows: Bool
    private let saver = CaptureSaver()
    private var settingsObserver: AnyCancellable?
    private var previewSideObserver: AnyCancellable?
    private var screenObserver: NSObjectProtocol?
    private var savingItems = Set<UUID>()
    private var trimmingItems = Set<UUID>()
    private var pipingURLs = Set<URL>()
    private var entries: [Entry] = [] // Newest first; retained until individually dismissed.
    private var shelves: [CGDirectDisplayID: Shelf] = [:]
    private var videoEditors: [UUID: VideoPreviewWindowController] = [:]

    init(settings: CaptureSettings? = nil, pipeline: MediaPipelineClient? = nil, presentsWindows: Bool = true) {
        let settings = settings ?? .shared
        self.settings = settings
        self.pipeline = pipeline ?? .shared
        self.presentsWindows = presentsWindows
        settingsObserver = settings.$saveDirectory.dropFirst().sink { [weak self] directory in
            guard let self else { return }
            self.entries.forEach { self.updateSaveButton($0, directory: directory) }
        }
        // @Published emits before the stored value changes, so lay out on the next run-loop turn.
        previewSideObserver = settings.$previewSide.dropFirst().removeDuplicates()
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in self?.layoutShelves(resetScroll: false) }
        screenObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.layoutShelves(resetScroll: false) }
        }
    }

    deinit {
        if let screenObserver { NotificationCenter.default.removeObserver(screenObserver) }
    }

    func show(_ item: CaptureItem, on screen: NSScreen? = nil, autoPipe: Bool = false) {
        guard !entries.contains(where: { $0.item.id == item.id }) else { return }
        let target = screen ?? NSScreen.screens.first(where: { $0.frame.contains(NSEvent.mouseLocation) }) ?? NSScreen.main
        let entry = Entry(item: item, displayID: Self.displayID(target))
        let id = item.id
        entry.content.onCopy = { [weak self] in self?.copy(id) }
        entry.content.onSave = { [weak self] in self?.save(id) }
        entry.content.onPipe = { [weak self] in self?.pipe(id) }
        entry.content.onShare = { [weak self] button in self?.share(id, from: button) }
        entry.content.onOpen = { [weak self] in self?.openPreview(id, startTrimming: false) }
        entry.content.onTrim = { [weak self] in self?.openPreview(id, startTrimming: true) }
        entry.content.onClose = { [weak self] in self?.dismiss(id) }
        entries.insert(entry, at: 0)
        isHiddenForCapture = false
        updateSaveButton(entry, directory: settings.saveDirectory)
        updatePipelineUI(entry)
        let shelf = shelves[entry.displayID] ?? makeShelf(displayID: entry.displayID)
        shelf.panel.activeCaptureID = id
        layoutShelves(resetScroll: true, resetDisplayID: entry.displayID)
        if autoPipe && item.kind == .recording && pipeline.shouldAutoSendRecordings {
            pipe(id)
        }
    }

    func hideForCapture() {
        isHiddenForCapture = true
        shelves.values.forEach { $0.panel.orderOut(nil) }
        videoEditors.values.forEach { $0.hide() }
    }

    func restoreAfterCapture() {
        isHiddenForCapture = false
        layoutShelves(resetScroll: false)
        if presentsWindows {
            videoEditors.values.forEach { $0.restore() }
        }
    }

    func dismiss(_ id: UUID) {
        guard let index = entries.firstIndex(where: { $0.item.id == id }) else { return }
        if let editor = videoEditors.removeValue(forKey: id) {
            editor.closeWindow()
        }
        if trimmingItems.remove(id) != nil {
            onTrimmingChanged?()
        }
        let displayID = entries[index].displayID
        let neighbors = entries.filter { $0.displayID == displayID }
        if let shelf = shelves[displayID], shelf.panel.activeCaptureID == id,
           let position = neighbors.firstIndex(where: { $0.item.id == id }) {
            shelf.panel.activeCaptureID = position + 1 < neighbors.count
                ? neighbors[position + 1].item.id
                : (position > 0 ? neighbors[position - 1].item.id : nil)
        }
        entries[index].content.removeFromSuperview()
        entries.remove(at: index)
        // A pending save keeps its own file and completion; closing a card never cancels it.
        layoutShelves(resetScroll: false)
    }

    func openPreview(_ id: UUID, startTrimming: Bool = false) {
        guard let entry = entries.first(where: { $0.item.id == id }) else { return }
        guard entry.item.kind == .recording else {
            if !startTrimming, presentsWindows {
                NSWorkspace.shared.open(entry.item.url)
            }
            return
        }
        if let existing = videoEditors[id] {
            existing.model.syncItem(entry.item, original: entry.originalItem)
            syncEditorSaveState(for: entry, directory: settings.saveDirectory)
            syncEditorPipelineState(for: entry)
            if presentsWindows && !isHiddenForCapture {
                existing.show(activateTrimMode: startTrimming)
            } else if startTrimming {
                existing.model.enterTrimMode()
            }
            return
        }

        let screen = NSScreen.screens.first(where: { Self.displayID($0) == entry.displayID }) ?? NSScreen.main
        let editor = VideoPreviewWindowController(item: entry.item, originalItem: entry.originalItem,
                                                  screen: screen, startTrimming: startTrimming)
        editor.window.onQuit = { [weak self] in self?.onQuitRequested?() }
        editor.model.onCopy = { [weak self] in self?.copy(id) }
        editor.model.onSave = { [weak self] in self?.save(id) }
        editor.model.onPipe = { [weak self] notes in self?.pipe(id, notes: notes) }
        editor.model.onShare = { [weak self] view in self?.share(id, from: view) }
        editor.model.onApplyTrim = { [weak self] result, andSave, andPipe, notes in
            self?.applyTrimmedMedia(for: id, result: result, andSave: andSave, andPipe: andPipe, notes: notes)
        }
        editor.model.onRevertOriginal = { [weak self] in self?.revertToOriginal(for: id) }
        editor.model.onTrimmingStateChanged = { [weak self] active in
            guard let self else { return }
            if active { self.trimmingItems.insert(id) } else { self.trimmingItems.remove(id) }
            self.onTrimmingChanged?()
        }
        editor.onClosed = { [weak self] closedID in
            guard let self else { return }
            self.videoEditors.removeValue(forKey: closedID)
            if self.trimmingItems.remove(closedID) != nil {
                self.onTrimmingChanged?()
            }
        }
        videoEditors[id] = editor
        syncEditorSaveState(for: entry, directory: settings.saveDirectory)
        syncEditorPipelineState(for: entry)
        if presentsWindows && !isHiddenForCapture {
            editor.show(activateTrimMode: startTrimming)
        }
    }

    func applyTrimmedMedia(for id: UUID, result: TrimmedVideoResult, andSave: Bool = false,
                           andPipe: Bool = false, notes: String? = nil) {
        guard let entry = entries.first(where: { $0.item.id == id }) else { return }
        entry.item = entry.item.updatingMedia(
            url: result.url,
            thumbnail: result.thumbnail,
            pixelSize: result.pixelSize,
            duration: result.duration,
            isTrimmed: true
        )
        entry.savedDirectory = nil
        entry.savedURL = nil
        entry.content.update(item: entry.item)
        videoEditors[id]?.model.syncItem(entry.item, original: entry.originalItem)
        updateSaveButton(entry, directory: settings.saveDirectory)
        updatePipelineUI(entry)
        if andSave {
            save(id)
        }
        if andPipe {
            pipe(id, notes: notes)
        }
    }

    func revertToOriginal(for id: UUID) {
        guard let entry = entries.first(where: { $0.item.id == id }) else { return }
        entry.item = entry.originalItem
        entry.savedDirectory = nil
        entry.savedURL = nil
        entry.content.update(item: entry.item)
        videoEditors[id]?.model.syncItem(entry.item, original: entry.originalItem)
        updateSaveButton(entry, directory: settings.saveDirectory)
        updatePipelineUI(entry)
    }

    private static func displayID(_ screen: NSScreen?) -> CGDirectDisplayID {
        (screen?.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? 0
    }

    private func makeShelf(displayID: CGDirectDisplayID) -> Shelf {
        let panel = CapturePreviewPanel(contentRect: CGRect(origin: .zero, size: PreviewStackLayout.cardSize),
                                        styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.becomesKeyOnlyIfNeeded = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.sharingType = .none
        panel.isReleasedWhenClosed = false
        panel.setAccessibilityLabel("Frame capture previews. Scroll to older captures.")
        let shelf = Shelf(panel: panel)
        shelves[displayID] = shelf
        panel.onCopy = { [weak self, weak panel] in
            if let id = panel?.activeCaptureID { self?.copy(id) }
        }
        panel.onSave = { [weak self, weak panel] in
            if let id = panel?.activeCaptureID { self?.save(id) }
        }
        panel.onPipe = { [weak self, weak panel] in
            if let id = panel?.activeCaptureID { self?.pipe(id) }
        }
        panel.onTrim = { [weak self, weak panel] in
            if let id = panel?.activeCaptureID { self?.openPreview(id, startTrimming: true) }
        }
        panel.onDismiss = { [weak self, weak panel] in
            if let id = panel?.activeCaptureID { self?.dismiss(id) }
        }
        panel.onQuit = { [weak self] in self?.onQuitRequested?() }
        panel.onMouseDown = { [weak self, weak shelf] point in
            guard let self, let shelf else { return }
            let location = shelf.document.convert(point, from: nil)
            if let entry = self.entries.first(where: { $0.displayID == displayID && $0.content.frame.contains(location) }) {
                shelf.panel.activeCaptureID = entry.item.id
                self.refreshActiveBorders(in: shelf, displayID: displayID)
            }
        }
        return shelf
    }

    private func layoutShelves(resetScroll: Bool, resetDisplayID: CGDirectDisplayID? = nil) {
        let screens = NSScreen.screens
        let fallback = NSScreen.main ?? screens.first
        let connectedIDs = Set(screens.map { Self.displayID($0) })
        if let fallback {
            for entry in entries where !connectedIDs.contains(entry.displayID) {
                entry.displayID = Self.displayID(fallback)
            }
        }
        let groups = Dictionary(grouping: entries, by: \.displayID)
        for id in Array(shelves.keys) where groups[id] == nil {
            shelves.removeValue(forKey: id)?.panel.close()
        }
        for (id, cards) in groups {
            let shelf = shelves[id] ?? makeShelf(displayID: id)
            let screen = screens.first(where: { Self.displayID($0) == id }) ?? fallback
            let visible = screen?.visibleFrame ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
            let frame = PreviewStackLayout.panelFrame(visibleFrame: visible, count: cards.count,
                                                     side: settings.previewSide)
            let oldOrigin = shelf.scrollView.contentView.bounds.origin
            shelf.document.subviews.forEach { $0.removeFromSuperview() }
            let frames = PreviewStackLayout.cardFrames(count: cards.count)
            for (entry, cardFrame) in zip(cards, frames) {
                entry.content.frame = cardFrame
                shelf.document.addSubview(entry.content)
            }
            shelf.document.setFrameSize(CGSize(width: PreviewStackLayout.cardSize.width,
                                              height: PreviewStackLayout.documentHeight(count: cards.count)))
            shelf.panel.setFrame(frame, display: true)
            shelf.scrollView.frame = CGRect(origin: .zero, size: frame.size)
            shelf.scrollView.tile()
            if !cards.contains(where: { $0.item.id == shelf.panel.activeCaptureID }) {
                shelf.panel.activeCaptureID = cards.first?.item.id
            }
            refreshActiveBorders(in: shelf, displayID: id)
            let maxY = max(0, shelf.document.frame.height - shelf.scrollView.contentView.bounds.height)
            let reset = resetScroll && (resetDisplayID == nil || resetDisplayID == id)
            let origin = reset ? CGPoint.zero : CGPoint(x: 0, y: min(max(0, oldOrigin.y), maxY))
            shelf.scrollView.contentView.scroll(to: origin)
            shelf.scrollView.reflectScrolledClipView(shelf.scrollView.contentView)
            if presentsWindows && !isHiddenForCapture { shelf.panel.orderFrontRegardless() }
        }
    }

    private func refreshActiveBorders(in shelf: Shelf, displayID: CGDirectDisplayID) {
        for entry in entries where entry.displayID == displayID {
            entry.content.layer?.borderColor = (entry.item.id == shelf.panel.activeCaptureID
                ? NSColor(red: 0.43, green: 0.91, blue: 0.77, alpha: 0.45)
                : NSColor.white.withAlphaComponent(0.15)).cgColor
        }
    }

    private func copy(_ id: UUID) {
        guard let entry = entries.first(where: { $0.item.id == id }) else { return }
        let item = entry.item
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        let value = NSPasteboardItem()
        value.setString(item.url.absoluteString, forType: .fileURL)
        if item.kind == .screenshot, let data = try? Data(contentsOf: item.url) {
            value.setData(data, forType: .png)
            if let tiff = NSImage(data: data)?.tiffRepresentation { value.setData(tiff, forType: .tiff) }
        }
        pasteboard.writeObjects([value])
        entry.content.copyButton.title = "Copied"
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.8) { [weak entry] in
            entry?.content.copyButton.title = "Copy"
        }
    }

    func save(_ id: UUID) {
        guard let entry = entries.first(where: { $0.item.id == id }), !savingItems.contains(id) else { return }
        let item = entry.item
        let directory = settings.saveDirectory
        savingItems.insert(id)
        updateSaveButton(entry, directory: directory)
        Task { [weak self, saver] in
            do {
                let destination = try await saver.save(item.url, to: directory)
                guard let self else { return }
                savingItems.remove(id)
                defer { onSaveFinished?(nil) }
                guard let current = entries.first(where: { $0.item.id == id }) else { return }
                current.savedDirectory = directory
                current.savedURL = destination
                updateSaveButton(current, directory: settings.saveDirectory)
            } catch {
                guard let self else { return }
                savingItems.remove(id)
                defer { onSaveFinished?(error) }
                guard let current = entries.first(where: { $0.item.id == id }) else { return }
                updateSaveButton(current, directory: settings.saveDirectory)
                guard !isHiddenForCapture, let panel = shelves[current.displayID]?.panel,
                      panel.isVisible, panel.attachedSheet == nil else { return }
                let alert = NSAlert()
                alert.alertStyle = .warning
                alert.messageText = "The capture couldn’t be saved."
                alert.informativeText = "Couldn’t save to \(directory.path).\n\n\(error.localizedDescription)\n\nYou can change the save folder in Settings."
                alert.addButton(withTitle: "OK")
                alert.addButton(withTitle: "Settings…")
                alert.beginSheetModal(for: panel) { [weak self] response in
                    if response == .alertSecondButtonReturn { self?.onOpenSettings?() }
                }
            }
        }
    }

    private func updateSaveButton(_ entry: Entry, directory: URL) {
        let isSaving = savingItems.contains(entry.item.id)
        let saved = entry.savedDirectory == directory && entry.savedURL.map { FileManager.default.fileExists(atPath: $0.path) } == true
        entry.content.saveButton.title = isSaving ? "Saving…" : (saved ? "Saved" : "Save")
        entry.content.saveButton.isEnabled = !isSaving
        entry.content.saveButton.toolTip = saved ? "Saved to \(entry.savedURL!.path)" : "Save to \(directory.path) (⌘S)"
        entry.content.saveButton.setAccessibilityLabel(entry.content.saveButton.title)
        syncEditorSaveState(for: entry, directory: directory)
    }

    private func syncEditorSaveState(for entry: Entry, directory: URL) {
        guard let editor = videoEditors[entry.item.id] else { return }
        let isSaving = savingItems.contains(entry.item.id)
        let saved = entry.savedDirectory == directory && entry.savedURL.map { FileManager.default.fileExists(atPath: $0.path) } == true
        editor.model.syncSaveState(isSaving: isSaving, isSaved: saved, savedPath: saved ? entry.savedURL?.path : nil)
    }

    func pipe(_ id: UUID, notes: String? = nil, title: String? = nil) {
        guard let entry = entries.first(where: { $0.item.id == id }) else { return }
        let item = entry.item
        let targetURL = item.url
        guard !pipingURLs.contains(targetURL) else { return }

        pipingURLs.insert(targetURL)
        entry.pipelineStates[targetURL] = .uploading
        updatePipelineUI(entry)

        var extraTags: [String] = []
        if item.isTrimmed { extraTags.append("trimmed") }
        if item.kind == .screenshot { extraTags.append("screenshot") }

        Task { [weak self, pipeline] in
            do {
                let result = try await pipeline.upload(
                    fileURL: targetURL,
                    title: title,
                    notes: notes,
                    tags: extraTags
                )
                guard let self else { return }
                self.pipingURLs.remove(targetURL)
                if let current = self.entries.first(where: { $0.item.id == id }) {
                    current.pipelineStates[targetURL] = .sent(result)
                    self.updatePipelineUI(current)
                }
            } catch {
                guard let self else { return }
                self.pipingURLs.remove(targetURL)
                if let current = self.entries.first(where: { $0.item.id == id }) {
                    current.pipelineStates[targetURL] = .failed(error.localizedDescription)
                    self.updatePipelineUI(current)
                }
            }
        }
    }

    private func updatePipelineUI(_ entry: Entry) {
        entry.content.updatePipelineState(entry.currentPipelineState)
        syncEditorPipelineState(for: entry)
    }

    private func syncEditorPipelineState(for entry: Entry) {
        guard let editor = videoEditors[entry.item.id] else { return }
        editor.model.syncPipelineState(entry.currentPipelineState)
    }

    private func share(_ id: UUID, from view: NSView) {
        guard let entry = entries.first(where: { $0.item.id == id }) else { return }
        let picker = NSSharingServicePicker(items: [entry.item.url])
        entry.sharePicker = picker
        picker.show(relativeTo: view.bounds, of: view, preferredEdge: .maxY)
    }
}

@MainActor
private final class CapturePreviewPanel: NSPanel {
    var activeCaptureID: UUID?
    var onMouseDown: ((CGPoint) -> Void)?
    var onCopy: (() -> Void)?
    var onSave: (() -> Void)?
    var onPipe: (() -> Void)?
    var onTrim: (() -> Void)?
    var onDismiss: (() -> Void)?
    var onQuit: (() -> Void)?
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
    override func sendEvent(_ event: NSEvent) {
        if event.type == .leftMouseDown { onMouseDown?(event.locationInWindow) }
        super.sendEvent(event)
    }
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        guard event.modifierFlags.intersection(.deviceIndependentFlagsMask).subtracting(.capsLock) == .command else {
            return super.performKeyEquivalent(with: event)
        }
        switch event.charactersIgnoringModifiers?.lowercased() {
        case "q": onQuit?(); return true
        case "c": onCopy?(); return true
        case "s": onSave?(); return true
        case "p": onPipe?(); return true
        case "t": onTrim?(); return true
        case "w": onDismiss?(); return true
        default: return super.performKeyEquivalent(with: event)
        }
    }
    override func keyDown(with event: NSEvent) {
        if event.modifierFlags.intersection(.deviceIndependentFlagsMask).subtracting(.capsLock) == .command {
            switch event.charactersIgnoringModifiers?.lowercased() {
            case "q": onQuit?(); return
            case "c": onCopy?(); return
            case "s": onSave?(); return
            case "p": onPipe?(); return
            case "t": onTrim?(); return
            case "w": onDismiss?(); return
            default: break
            }
        }
        if event.keyCode == 53 { onDismiss?(); return }
        super.keyDown(with: event)
    }
}

@MainActor
private final class PreviewContentView: NSView {
    var onCopy: (() -> Void)?
    var onSave: (() -> Void)?
    var onPipe: (() -> Void)? {
        didSet { thumbnailView.onRetryPipe = onPipe }
    }
    var onShare: ((NSButton) -> Void)?
    var onOpen: (() -> Void)? {
        didSet { thumbnailView.onOpen = onOpen }
    }
    var onTrim: (() -> Void)? {
        didSet { thumbnailView.onTrim = onTrim }
    }
    var onClose: (() -> Void)?
    let copyButton = PreviewActionButton(title: "Copy", symbol: "doc.on.doc")
    let saveButton = PreviewActionButton(title: "Save", symbol: "square.and.arrow.down")
    let pipeButton = PreviewActionButton(title: "Pipe", symbol: "paperplane")
    private let titleLabel: NSTextField
    private let detailLabel: NSTextField
    private let thumbnailView: DraggableCaptureThumbnail
    override var isFlipped: Bool { true }

    init(item: CaptureItem) {
        titleLabel = Self.makeLabel("", size: 10, weight: .semibold, color: .white)
        detailLabel = Self.makeLabel("", size: 10, weight: .medium, color: .secondaryLabelColor)
        thumbnailView = DraggableCaptureThumbnail(item: item)
        super.init(frame: CGRect(x: 0, y: 0, width: 318, height: 278))
        wantsLayer = true
        layer?.cornerRadius = 17
        layer?.masksToBounds = true
        layer?.borderWidth = 1
        layer?.borderColor = NSColor.white.withAlphaComponent(0.15).cgColor
        let material = NSVisualEffectView(frame: bounds)
        material.autoresizingMask = [.width, .height]
        material.material = .hudWindow
        material.blendingMode = .behindWindow
        material.state = .active
        material.appearance = NSAppearance(named: .darkAqua)
        addSubview(material)

        let mark = NSImageView(frame: CGRect(x: 13, y: 13, width: 17, height: 17))
        mark.image = NSImage(systemSymbolName: "checkmark.circle.fill", accessibilityDescription: "Captured")
        mark.contentTintColor = NSColor(red: 0.39, green: 0.9, blue: 0.77, alpha: 1)
        addSubview(mark)

        titleLabel.frame = CGRect(x: 37, y: 15, width: 220, height: 15)
        addSubview(titleLabel)

        let close = ClosureButton(frame: CGRect(x: 280, y: 10, width: 25, height: 25))
        close.isBordered = false
        close.image = NSImage(systemSymbolName: "xmark", accessibilityDescription: "Dismiss preview")
        close.contentTintColor = .secondaryLabelColor
        close.toolTip = "Dismiss preview (⌘W)"
        close.setAccessibilityLabel("Dismiss preview")
        close.handler = { [weak self] in self?.onClose?() }
        addSubview(close)

        thumbnailView.frame = CGRect(x: 12, y: 42, width: 294, height: 156)
        thumbnailView.autoresizingMask = [.width]
        addSubview(thumbnailView)

        detailLabel.frame = CGRect(x: 13, y: 207, width: 194, height: 15)
        addSubview(detailLabel)
        let drag = Self.makeLabel("Drag to share ↗", size: 10, weight: .regular, color: .tertiaryLabelColor)
        drag.alignment = .right
        drag.frame = CGRect(x: 202, y: 207, width: 103, height: 15)
        addSubview(drag)

        let shareButton = PreviewActionButton(title: "Share", symbol: "square.and.arrow.up")
        let buttonSpecs: [(PreviewActionButton, CGFloat)] = [
            (copyButton, 67),
            (saveButton, 67),
            (pipeButton, 75),
            (shareButton, 67)
        ]
        var nextX: CGFloat = 12
        for (button, width) in buttonSpecs {
            button.frame = CGRect(x: nextX, y: 232, width: width, height: 33)
            addSubview(button)
            nextX += width + 6
        }
        copyButton.toolTip = "Copy capture (⌘C)"
        saveButton.toolTip = "Save to your default folder (⌘S)"
        pipeButton.toolTip = "Send capture to media pipeline (⌘P)"
        shareButton.toolTip = "Open the macOS share menu"
        copyButton.handler = { [weak self] in self?.onCopy?() }
        saveButton.handler = { [weak self] in self?.onSave?() }
        pipeButton.handler = { [weak self] in self?.onPipe?() }
        shareButton.handler = { [weak self, weak shareButton] in
            if let shareButton { self?.onShare?(shareButton) }
        }
        update(item: item)
        updatePipelineState(.idle)
        appearance = NSAppearance(named: .darkAqua)
    }

    required init?(coder: NSCoder) { nil }

    func update(item: CaptureItem) {
        let heading = item.kind == .screenshot ? "SCREENSHOT" : (item.isTrimmed ? "RECORDING · TRIMMED" : "RECORDING")
        titleLabel.attributedStringValue = NSAttributedString(string: heading, attributes: [
            .font: NSFont.systemFont(ofSize: 10, weight: .semibold),
            .foregroundColor: NSColor.white,
            .kern: 1.3
        ])
        var metadata = "\(item.kind == .screenshot ? "PNG" : "MP4")  ·  \(Int(item.pixelSize.width)) × \(Int(item.pixelSize.height))"
        if let duration = item.duration {
            let seconds = max(0, Int(duration.rounded()))
            metadata += String(format: "  ·  %d:%02d", seconds / 60, seconds % 60)
        }
        detailLabel.stringValue = metadata
        thumbnailView.update(item: item)
    }

    func updatePipelineState(_ state: MediaPipelineState) {
        let mint = NSColor(red: 0.43, green: 0.91, blue: 0.77, alpha: 1)
        switch state {
        case .idle:
            pipeButton.title = "Pipe"
            pipeButton.image = NSImage(systemSymbolName: "paperplane", accessibilityDescription: nil)
            pipeButton.contentTintColor = .white
            pipeButton.layer?.backgroundColor = NSColor.white.withAlphaComponent(0.09).cgColor
            pipeButton.isEnabled = true
            pipeButton.toolTip = "Send capture to media pipeline (⌘P)"
            pipeButton.setAccessibilityLabel("Send to pipeline")
        case .uploading:
            pipeButton.title = "Piping…"
            pipeButton.image = NSImage(systemSymbolName: "arrow.up.circle", accessibilityDescription: nil)
            pipeButton.contentTintColor = mint
            pipeButton.layer?.backgroundColor = mint.withAlphaComponent(0.14).cgColor
            pipeButton.isEnabled = false
            pipeButton.toolTip = "Uploading capture to media pipeline…"
            pipeButton.setAccessibilityLabel("Piping to media pipeline")
        case .sent(let result):
            pipeButton.title = "Sent"
            pipeButton.image = NSImage(systemSymbolName: "checkmark.circle.fill", accessibilityDescription: nil)
            pipeButton.contentTintColor = mint
            pipeButton.layer?.backgroundColor = mint.withAlphaComponent(0.14).cgColor
            pipeButton.isEnabled = true
            pipeButton.toolTip = "\(result.badgeSummary) — click to send again (⌘P)"
            pipeButton.setAccessibilityLabel(result.badgeSummary)
        case .failed(let message):
            pipeButton.title = "Retry"
            pipeButton.image = NSImage(systemSymbolName: "exclamationmark.arrow.circlepath", accessibilityDescription: nil)
            pipeButton.contentTintColor = .systemOrange
            pipeButton.layer?.backgroundColor = NSColor.systemOrange.withAlphaComponent(0.16).cgColor
            pipeButton.isEnabled = true
            pipeButton.toolTip = "Pipeline upload failed: \(message) — click to retry (⌘P)"
            pipeButton.setAccessibilityLabel("Retry media pipeline upload")
        }
        thumbnailView.updatePipelineState(state)
    }

    private static func makeLabel(_ text: String, size: CGFloat, weight: NSFont.Weight, color: NSColor) -> NSTextField {
        let label = NSTextField(labelWithString: text)
        label.font = .systemFont(ofSize: size, weight: weight)
        label.textColor = color
        label.lineBreakMode = .byTruncatingTail
        return label
    }
}

@MainActor
private class ClosureButton: NSButton {
    var handler: (() -> Void)?
    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        target = self
        action = #selector(invoke)
        focusRingType = .none
    }
    required init?(coder: NSCoder) { nil }
    @objc private func invoke() { handler?() }
}

@MainActor
private final class PreviewActionButton: ClosureButton {
    init(title: String, symbol: String) {
        super.init(frame: .zero)
        self.title = title
        image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
        imagePosition = .imageLeading
        imageHugsTitle = true
        font = .systemFont(ofSize: 10.5, weight: .medium)
        bezelStyle = .rounded
        isBordered = false
        contentTintColor = .white
        wantsLayer = true
        layer?.cornerRadius = 8
        layer?.backgroundColor = NSColor.white.withAlphaComponent(0.09).cgColor
        setAccessibilityLabel(title)
    }
    required init?(coder: NSCoder) { nil }
}

@MainActor
private final class PipelineStatusBadge: ClosureButton {
    private var currentState: MediaPipelineState = .idle

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        imagePosition = .imageLeading
        imageHugsTitle = true
        font = .systemFont(ofSize: 10, weight: .semibold)
        bezelStyle = .rounded
        isBordered = false
        wantsLayer = true
        layer?.cornerRadius = 11
        layer?.borderWidth = 1
        isHidden = true
    }

    required init?(coder: NSCoder) { nil }

    func update(state: MediaPipelineState) {
        currentState = state
        let mint = NSColor(red: 0.43, green: 0.91, blue: 0.77, alpha: 1)
        switch state {
        case .idle:
            isHidden = true
            isEnabled = false
        case .uploading:
            isHidden = false
            isEnabled = false
            image = NSImage(systemSymbolName: "arrow.up.circle.fill", accessibilityDescription: nil)
            contentTintColor = mint
            layer?.backgroundColor = NSColor(red: 0.05, green: 0.07, blue: 0.09, alpha: 0.86).cgColor
            layer?.borderColor = mint.withAlphaComponent(0.45).cgColor
            attributedTitle = Self.styledTitle("Piping…", color: mint)
            toolTip = "Uploading capture to media pipeline…"
        case .sent(let result):
            isHidden = false
            isEnabled = false
            image = NSImage(systemSymbolName: "checkmark.circle.fill", accessibilityDescription: nil)
            contentTintColor = mint
            layer?.backgroundColor = NSColor(red: 0.05, green: 0.07, blue: 0.09, alpha: 0.86).cgColor
            layer?.borderColor = mint.withAlphaComponent(0.5).cgColor
            attributedTitle = Self.styledTitle(result.badgeSummary, color: .white)
            toolTip = result.badgeSummary
        case .failed(let message):
            isHidden = false
            isEnabled = true
            image = NSImage(systemSymbolName: "exclamationmark.triangle.fill", accessibilityDescription: nil)
            contentTintColor = .systemOrange
            layer?.backgroundColor = NSColor(red: 0.14, green: 0.07, blue: 0.04, alpha: 0.9).cgColor
            layer?.borderColor = NSColor.systemOrange.withAlphaComponent(0.55).cgColor
            attributedTitle = Self.styledTitle("Retry", color: .systemOrange)
            toolTip = "Pipeline upload failed: \(message) — click to retry"
        }
        sizeToFit()
        let width = min(max(frame.width + 14, 62), 186)
        frame = CGRect(x: 8, y: 8, width: width, height: 22)
    }

    override func resetCursorRects() {
        if case .failed = currentState {
            addCursorRect(bounds, cursor: .pointingHand)
        }
    }

    private static func styledTitle(_ text: String, color: NSColor) -> NSAttributedString {
        NSAttributedString(string: text, attributes: [
            .font: NSFont.systemFont(ofSize: 10, weight: .semibold),
            .foregroundColor: color
        ])
    }
}

@MainActor
private final class TrimOverlayButton: ClosureButton {
    private var tracking: NSTrackingArea?
    private var isHovered = false {
        didSet { updateStyle() }
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        title = "Trim"
        image = NSImage(systemSymbolName: "scissors", accessibilityDescription: "Trim video")
        imagePosition = .imageLeading
        imageHugsTitle = true
        font = .systemFont(ofSize: 10.5, weight: .semibold)
        bezelStyle = .rounded
        isBordered = false
        wantsLayer = true
        layer?.cornerRadius = 12
        layer?.borderWidth = 1
        toolTip = "Quick trim video (⌘T)"
        setAccessibilityLabel("Trim video")
        updateStyle()
    }

    required init?(coder: NSCoder) { nil }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
                                  owner: self, userInfo: nil)
        addTrackingArea(area)
        tracking = area
    }

    override func mouseEntered(with event: NSEvent) {
        isHovered = true
    }

    override func mouseExited(with event: NSEvent) {
        isHovered = false
    }

    override func resetCursorRects() {
        addCursorRect(bounds, cursor: .pointingHand)
    }

    private func updateStyle() {
        let mint = NSColor(red: 0.43, green: 0.91, blue: 0.77, alpha: 1)
        if isHovered {
            layer?.backgroundColor = mint.cgColor
            layer?.borderColor = mint.cgColor
            contentTintColor = NSColor(red: 0.04, green: 0.09, blue: 0.08, alpha: 1)
            attributedTitle = NSAttributedString(string: "Trim", attributes: [
                .font: NSFont.systemFont(ofSize: 10.5, weight: .semibold),
                .foregroundColor: NSColor(red: 0.04, green: 0.09, blue: 0.08, alpha: 1)
            ])
        } else {
            layer?.backgroundColor = NSColor(red: 0.05, green: 0.07, blue: 0.09, alpha: 0.84).cgColor
            layer?.borderColor = NSColor.white.withAlphaComponent(0.22).cgColor
            contentTintColor = mint
            attributedTitle = NSAttributedString(string: "Trim", attributes: [
                .font: NSFont.systemFont(ofSize: 10.5, weight: .semibold),
                .foregroundColor: NSColor.white
            ])
        }
    }
}

@MainActor
private final class DraggableCaptureThumbnail: NSView, NSDraggingSource {
    var onOpen: (() -> Void)?
    var onTrim: (() -> Void)?
    var onRetryPipe: (() -> Void)?
    private var item: CaptureItem
    private var mouseDownPoint: CGPoint?
    private var startedDrag = false
    private let trimButton: TrimOverlayButton?
    private let pipelineBadge = PipelineStatusBadge(frame: CGRect(x: 8, y: 8, width: 72, height: 22))
    override var isFlipped: Bool { true }

    init(item: CaptureItem) {
        self.item = item
        if item.kind == .recording {
            self.trimButton = TrimOverlayButton(frame: CGRect(x: 0, y: 8, width: 62, height: 24))
        } else {
            self.trimButton = nil
        }
        super.init(frame: .zero)
        wantsLayer = true
        layer?.cornerRadius = 9
        layer?.masksToBounds = true
        layer?.backgroundColor = NSColor.black.withAlphaComponent(0.4).cgColor
        toolTip = item.kind == .screenshot ? "Click to open. Drag to any app." : "Click to play & trim. Drag to any app."
        setAccessibilityElement(true)
        setAccessibilityRole(.image)
        setAccessibilityLabel(item.kind == .screenshot ? "Screenshot preview. Click to open or drag to share." : "Recording preview. Click to play and trim, or drag to share.")
        pipelineBadge.handler = { [weak self] in self?.onRetryPipe?() }
        addSubview(pipelineBadge)
        if let trimButton {
            trimButton.handler = { [weak self] in self?.onTrim?() }
            addSubview(trimButton)
        }
    }
    required init?(coder: NSCoder) { nil }

    override func layout() {
        super.layout()
        if let trimButton {
            let width: CGFloat = 62
            let height: CGFloat = 24
            trimButton.frame = CGRect(x: max(8, bounds.width - width - 8), y: 8, width: width, height: height)
        }
        let maxBadgeWidth = trimButton != nil ? max(64, bounds.width - 84) : max(64, bounds.width - 16)
        pipelineBadge.frame = CGRect(
            x: 8,
            y: 8,
            width: min(pipelineBadge.frame.width, maxBadgeWidth),
            height: 22
        )
    }

    func update(item: CaptureItem) {
        self.item = item
        needsDisplay = true
    }

    func updatePipelineState(_ state: MediaPipelineState) {
        pipelineBadge.update(state: state)
        needsLayout = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let size = item.thumbnail.size
        guard size.width > 0, size.height > 0 else { return }
        let scale = min(bounds.width / size.width, bounds.height / size.height)
        let target = CGRect(x: (bounds.width - size.width * scale) / 2,
                            y: (bounds.height - size.height * scale) / 2,
                            width: size.width * scale, height: size.height * scale)
        item.thumbnail.draw(in: target, from: .zero, operation: .sourceOver, fraction: 1,
                            respectFlipped: true, hints: [.interpolation: NSImageInterpolation.high])
        if item.kind == .recording {
            let circle = CGRect(x: bounds.midX - 19, y: bounds.midY - 19, width: 38, height: 38)
            NSColor.black.withAlphaComponent(0.6).setFill()
            NSBezierPath(ovalIn: circle).fill()
            if let play = NSImage(systemSymbolName: "play.fill", accessibilityDescription: nil) {
                let config = NSImage.SymbolConfiguration(pointSize: 16, weight: .semibold)
                play.withSymbolConfiguration(config)?.draw(in: CGRect(x: bounds.midX - 7, y: bounds.midY - 9, width: 18, height: 18),
                                                          from: .zero, operation: .sourceOver, fraction: 1,
                                                          respectFlipped: true, hints: nil)
            }
        }
    }

    override func resetCursorRects() { addCursorRect(bounds, cursor: .openHand) }
    override func mouseDown(with event: NSEvent) {
        mouseDownPoint = convert(event.locationInWindow, from: nil)
        startedDrag = false
    }
    override func mouseDragged(with event: NSEvent) {
        guard !startedDrag, let origin = mouseDownPoint else { return }
        let point = convert(event.locationInWindow, from: nil)
        guard hypot(point.x - origin.x, point.y - origin.y) > 4 else { return }
        startedDrag = true
        let draggingItem = NSDraggingItem(pasteboardWriter: item.url as NSURL)
        draggingItem.setDraggingFrame(bounds, contents: item.thumbnail)
        beginDraggingSession(with: [draggingItem], event: event, source: self)
    }
    override func mouseUp(with event: NSEvent) {
        defer { mouseDownPoint = nil }
        if !startedDrag, bounds.contains(convert(event.locationInWindow, from: nil)) {
            onOpen?()
        }
    }
    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation { .copy }
    func ignoreModifierKeys(for session: NSDraggingSession) -> Bool { true }
}
