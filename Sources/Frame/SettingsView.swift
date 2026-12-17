import AppKit
import SwiftUI

struct SettingsView: View {
    @ObservedObject var settings: CaptureSettings
    @ObservedObject var pipeline: MediaPipelineClient
    private let mint = Color(red: 0.43, green: 0.91, blue: 0.77)

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                saveLocationSection

                Divider().overlay(Color.white.opacity(0.08))

                capturePreviewsSection

                Divider().overlay(Color.white.opacity(0.08))

                mediaPipelineSection
            }.padding(24)
        }
        .frame(width: 540, height: 590)
        .background(LinearGradient(colors: [Color(red: 0.075, green: 0.09, blue: 0.105),
                                           Color(red: 0.045, green: 0.052, blue: 0.064)],
                                   startPoint: .topLeading, endPoint: .bottomTrailing))
        .preferredColorScheme(.dark)
    }

    private var saveLocationSection: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
                Image(systemName: "folder.badge.gearshape")
                    .font(.system(size: 24, weight: .light))
                    .foregroundStyle(mint)
                VStack(alignment: .leading, spacing: 4) {
                    Text("Save location").font(.system(size: 19, weight: .semibold))
                    Text("One click. Right where you want it.")
                        .font(.system(size: 11)).foregroundStyle(.secondary)
                }
            }

            VStack(alignment: .leading, spacing: 10) {
                Text("DEFAULT FOLDER").font(.system(size: 9, weight: .semibold)).tracking(1.4)
                    .foregroundStyle(.secondary)
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: "folder.fill").foregroundStyle(mint).font(.system(size: 16))
                    Text(settings.saveDirectory.path)
                        .font(.system(size: 11, design: .monospaced))
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityLabel("Default save folder: \(settings.saveDirectory.path)")
                }
            }
            .padding(14).frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.white.opacity(0.04))
            .clipShape(RoundedRectangle(cornerRadius: 11))
            .overlay(RoundedRectangle(cornerRadius: 11).stroke(Color.white.opacity(0.08)))

            HStack(spacing: 10) {
                Button("Change Folder…", action: chooseFolder)
                    .buttonStyle(.borderedProminent).tint(mint)
                Button("Show in Finder") { NSWorkspace.shared.open(settings.saveDirectory) }
                    .buttonStyle(.bordered)
                    .disabled(!FileManager.default.fileExists(atPath: settings.saveDirectory.path))
                Spacer(minLength: 0)
            }.controlSize(.regular)

            Text("Save writes screenshots and recordings directly to this folder. Changes are saved automatically.")
                .font(.system(size: 11)).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var capturePreviewsSection: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
                Image(systemName: "rectangle.stack")
                    .font(.system(size: 24, weight: .light))
                    .foregroundStyle(mint)
                VStack(alignment: .leading, spacing: 4) {
                    Text("Capture previews").font(.system(size: 19, weight: .semibold))
                    Text("Choose the corner where capture cards stack up.")
                        .font(.system(size: 11)).foregroundStyle(.secondary)
                }
            }

            HStack(spacing: 12) {
                Text("Thumbnail side").font(.system(size: 12, weight: .medium))
                Picker("Thumbnail side", selection: $settings.previewSide) {
                    ForEach(PreviewSide.allCases) { side in
                        Text(side.title).tag(side)
                    }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(width: 160)
                Spacer(minLength: 0)
            }

            Text("New captures stack in the \(settings.previewSide.cornerDescription) corner of each display.")
                .font(.system(size: 11)).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var mediaPipelineSection: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
                Image(systemName: "paperplane.circle")
                    .font(.system(size: 24, weight: .light))
                    .foregroundStyle(mint)
                VStack(alignment: .leading, spacing: 4) {
                    Text("Media pipeline").font(.system(size: 19, weight: .semibold))
                    Text("Pipe finished recordings or captures to any external HTTP ingest endpoint.")
                        .font(.system(size: 11)).foregroundStyle(.secondary)
                }
            }

            VStack(alignment: .leading, spacing: 13) {
                Toggle(isOn: $pipeline.enabled) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Enable Media Pipeline")
                            .font(.system(size: 12, weight: .medium))
                        Text("Allow Frame to upload captures to your configured HTTP endpoint.")
                            .font(.system(size: 10.5)).foregroundStyle(.secondary)
                    }
                }
                .toggleStyle(.switch)
                .tint(mint)

                Toggle(isOn: $pipeline.autoSendRecordings) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Auto-Pipe Recordings to Media Pipeline")
                            .font(.system(size: 12, weight: .medium))
                        Text("Automatically upload finished recordings in the background without blocking saving or trimming.")
                            .font(.system(size: 10.5)).foregroundStyle(.secondary)
                    }
                }
                .toggleStyle(.switch)
                .tint(mint)
                .disabled(!pipeline.enabled)

                Divider().overlay(Color.white.opacity(0.06))

                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text("PIPELINE ENDPOINT URL")
                            .font(.system(size: 9, weight: .semibold)).tracking(1.4)
                            .foregroundStyle(.secondary)
                        Spacer()
                        if !MediaPipelineClient.defaultEndpointURL.isEmpty,
                           pipeline.endpointURLString != MediaPipelineClient.defaultEndpointURL {
                            Button("Reset default") { pipeline.resetEndpointToDefault() }
                                .buttonStyle(.plain)
                                .font(.system(size: 10, weight: .medium))
                                .foregroundStyle(mint)
                        }
                    }
                    TextField("https://example.ts.net:8805/api/ingest/upload", text: $pipeline.endpointURLString)
                        .textFieldStyle(.roundedBorder)
                        .font(.system(size: 11, design: .monospaced))
                        .disabled(!pipeline.enabled)
                }

                HStack(alignment: .top, spacing: 12) {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text("SERIES")
                                .font(.system(size: 9, weight: .semibold)).tracking(1.4)
                                .foregroundStyle(.secondary)
                            Spacer()
                            Menu {
                                ForEach(MediaPipelineClient.suggestedSeries, id: \.self) { preset in
                                    Button(preset) { pipeline.series = preset }
                                }
                            } label: {
                                Text("Presets")
                                    .font(.system(size: 10, weight: .medium))
                                    .foregroundStyle(mint)
                            }
                            .menuStyle(.borderlessButton)
                            .fixedSize()
                        }
                        TextField("day-in-the-life", text: $pipeline.series)
                            .textFieldStyle(.roundedBorder)
                            .font(.system(size: 11, design: .monospaced))
                            .disabled(!pipeline.enabled)
                    }

                    VStack(alignment: .leading, spacing: 6) {
                        Text("COURSE DAY")
                            .font(.system(size: 9, weight: .semibold)).tracking(1.4)
                            .foregroundStyle(.secondary)
                        TextField("Optional (1–5)", text: $pipeline.courseDay)
                            .textFieldStyle(.roundedBorder)
                            .font(.system(size: 11, design: .monospaced))
                            .disabled(!pipeline.enabled)
                    }
                    .frame(width: 120)
                }
            }
            .padding(14).frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.white.opacity(0.04))
            .clipShape(RoundedRectangle(cornerRadius: 11))
            .overlay(RoundedRectangle(cornerRadius: 11).stroke(Color.white.opacity(0.08)))

            HStack(spacing: 10) {
                Button {
                    Task { _ = await pipeline.testConnection() }
                } label: {
                    HStack(spacing: 6) {
                        if pipeline.healthStatus == .checking {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "bolt.horizontal.circle")
                        }
                        Text(pipeline.healthStatus == .checking ? "Testing…" : "Test Pipeline")
                    }
                }
                .buttonStyle(.bordered)
                .disabled(pipeline.healthStatus == .checking)

                pipelineHealthBadge
                Spacer(minLength: 0)
            }.controlSize(.regular)
        }
    }

    @ViewBuilder
    private var pipelineHealthBadge: some View {
        switch pipeline.healthStatus {
        case .idle:
            HStack(spacing: 6) {
                Circle()
                    .fill(pipeline.enabled ? mint.opacity(0.75) : Color.secondary.opacity(0.4))
                    .frame(width: 7, height: 7)
                Text(pipeline.statusSummary)
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        case .checking:
            Text("Checking endpoint…")
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
        case .reachable(let latencyMs):
            HStack(spacing: 6) {
                Circle().fill(mint).frame(width: 7, height: 7)
                Text("Connected (\(latencyMs) ms)")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(mint)
            }
        case .unreachable(let reason):
            HStack(spacing: 6) {
                Circle().fill(Color.orange).frame(width: 7, height: 7)
                Text(reason)
                    .font(.system(size: 11))
                    .foregroundStyle(Color.orange)
                    .lineLimit(2)
            }
        }
    }

    private func chooseFolder() {
        let picker = NSOpenPanel()
        picker.title = "Select Frame save folder"
        picker.message = "Screenshots and recordings save here when you click Save."
        picker.prompt = "Choose Folder"
        picker.canChooseDirectories = true
        picker.canChooseFiles = false
        picker.allowsMultipleSelection = false
        picker.canCreateDirectories = true
        picker.directoryURL = settings.saveDirectory
        let onComplete: (NSApplication.ModalResponse) -> Void = { response in
            guard response == .OK, let directory = picker.url else { return }
            settings.setSaveDirectory(directory)
        }
        if let window = NSApp.keyWindow {
            picker.beginSheetModal(for: window, completionHandler: onComplete)
        } else {
            picker.begin(completionHandler: onComplete)
        }
    }
}
