import StimKit
import StimStores
import SwiftUI

struct WorkspaceDetail: View {
  var environment: Task<[String: String], Never>
  var statsReader: StatsReader
  var env: Workspace
  var page: WorktreePage
  var selectedPath: String
  var sampled: [String: UsageHistory]
  var usage: UsageHistory?
  var machine: MachineUsage?
  var reportsBundles: Bool
  var history: OwnerHistory
  var inspector: InspectorPresentation
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Binding var inspectorWidth: CGFloat
  @Binding var focusedID: String?
  @Binding var logQuery: LogQuery
  @Binding var logWorkspacePath: String?
  @State private var stats: (path: String, fetched: Fetched<ProjectStats>)?
  @State private var groupStats: [String: Fetched<ProjectStats>] = [:]
  @State private var contentHeight: CGFloat = 0
  @State private var viewing: ViewedDevice?
  @State private var buildSheet: BuildSheetSelection?
  @State private var logMoment: LogMoment?
  @EnvironmentObject private var actions: ActionCenter
  @EnvironmentObject private var checks: BuildPlanChecks
  @ObservedObject private var server = ServerSession.shared
  @Environment(\.workspaceAccess) private var access
  @Environment(\.windowSize) private var windowSize
  @Environment(\.colorSchemeContrast) private var contrast
  @Environment(\.tutorialHint) private var tutorialHint
  @Environment(\.tutorialLogsHighlight) private var tutorialLogsHighlight
  @State private var logsResizeStart: CGFloat?
  @AppStorage(AppPreferences.Key.logsDrawerHeight) private var logsHeight = Double(WorkspaceDetail.defaultLogsHeight)
  @AppStorage(AppPreferences.Key.showsLogs) private var showsLogs = false
  @State private var resizeStartWidth: CGFloat?
  @State private var width: CGFloat = 0

  static let inspectorWidth: CGFloat = 320
  static let widthWithInspector: CGFloat = 760
  static let minimumInspectorWidth: CGFloat = 280
  static let maximumInspectorWidth: CGFloat = 420
  private static let minimumContentWidth: CGFloat = 440
  private static let maximumCardWidth: CGFloat = 640

  var archived: [ArchivedWorkspace] = []
  var openArchive: (String) -> Void = { _ in }

  var archive: ArchivedWorkspace? = nil
  var archiveEnvironments: [Workspace] = []
  var openReplacement: (String) -> Void = { _ in }
  @State private var archiveNow = Date()
  @State private var archiveDetail: ArchiveDetail?
  @State private var archiveError: String?
  @State private var confirmingArchiveDelete = false
  #if DEBUG
    var fixtureDate: Date? = nil
    var fixtureDetail: ArchiveDetail? = nil
    var readsServer = true
    var fixtureServicesRun: ((ServicesAction, String?) async throws -> Void)? = nil
  #else
    private var fixtureDate: Date? { nil }
    private var fixtureDetail: ArchiveDetail? { nil }
    private var readsServer: Bool { true }
    private var fixtureServicesRun: ((ServicesAction, String?) async throws -> Void)? { nil }
  #endif

  private var archivedPage: ArchivedPage? {
    archive.map { ArchivedPage(archive: $0, detail: fixtureDetail ?? archiveDetail, now: fixtureDate ?? archiveNow) }
  }

  private var workspace: Workspace { archivedPage?.workspace ?? env }

  static func archived(
    _ archive: ArchivedWorkspace, environment: Task<[String: String], Never>, statsReader: StatsReader,
    environments: [Workspace] = [], inspector: InspectorPresentation = .column,
    inspectorWidth: Binding<CGFloat> = .constant(320),
    logQuery: Binding<LogQuery> = .constant(LogQuery()), openReplacement: @escaping (String) -> Void = { _ in }
  ) -> Self {
    let adapted = ArchivedPage(archive: archive, now: Date())
    return Self(
      environment: environment, statsReader: statsReader, env: adapted.workspace,
      page: WorktreePage.groups(environments: [adapted.workspace])[0], selectedPath: archive.projectRoot,
      sampled: [:], usage: nil, machine: nil, reportsBundles: false, history: OwnerHistory(),
      inspector: inspector, inspectorWidth: inspectorWidth, focusedID: .constant(nil), logQuery: logQuery,
      logWorkspacePath: .constant(nil), archive: archive, archiveEnvironments: environments, openReplacement: openReplacement)
  }

  var body: some View {
    let devices = workspace.orderedDevices
    let focused = devices.first { $0.id == focusedID } ?? devices.first
    HStack(spacing: 0) {
      content(devices: devices, focused: focused)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      if inspector == .column {
        HStack(spacing: 0) {
          Rectangle().fill(Palette.border).frame(width: 1).ignoresSafeArea(edges: .top)
            .overlay { resizeHandle }
          inspectorPanel
            .frame(width: Self.clampedInspectorWidth(inspectorWidth, detailWidth: width))
            .background(Palette.sidebar)
        }
        .transition(.move(edge: .trailing))
      }
    }
    .onGeometryChange(for: CGFloat.self) {
      $0.size.width
    } action: {
      width = $0
    }
    .overlay(alignment: .trailing) {
      if inspector == .overlay {
        inspectorPanel
          .frame(width: Self.inspectorWidth)
          .background(Palette.sidebar)
          .overlay(alignment: .leading) {
            Rectangle().fill(Palette.border).frame(width: 1).ignoresSafeArea(edges: .top)
          }
          .compositingGroup()
          .shadow(color: .black.opacity(0.25), radius: 16)
          .transition(.move(edge: .trailing))
      }
    }
    .animation(reduceMotion ? nil : .easeInOut(duration: 0.2), value: inspector)
    .navigationTitle(workspace.names.title)
    .sheet(item: $viewing) { viewed in
      DeviceViewer(
        environment: environment, env: page.apps.first { $0.path == viewed.workspace } ?? workspace, deviceID: viewed.id,
        owner: access.owner,
        machine: machine, windowSize: windowSize,
        revealInLogs: { slot, at in
          logWorkspacePath = viewed.workspace
          revealAgentActions(slot: slot, at: at)
        }, close: { viewing = nil }
      )
      .environmentObject(actions)
      .environment(\.tutorialHint, tutorialHint)
    }
    .sheet(item: $buildSheet) { selection in
      Group {
        if page.isUnified {
          BuildSheet(
            environment: environment, env: workspace, selection: selection, page: page,
            openLogs: openBuildLogs,
            openAppLogs: { app, query in
              logWorkspacePath = app.path
              openBuildLogs(query)
            })
        } else {
          BuildSheet(
            environment: environment, env: workspace, selection: selection, openLogs: openBuildLogs, archive: archive,
            logsExpired: archivedPage?.logsExpired ?? false, readsServer: readsServer)
        }
      }
      .environmentObject(actions)
      .environmentObject(checks)
    }
    .confirmationDialog(
      "Delete \(archive?.title ?? "archive") (\(archive?.removedLabel(now: fixtureDate ?? Date()) ?? ""))?",
      isPresented: $confirmingArchiveDelete, titleVisibility: .visible
    ) {
      Button("Delete Permanently", role: .destructive) {
        if let archive {
          actions.run(
            "Delete \(archive.title)", steps: [archive.deleteCommand(cwd: NSHomeDirectory())], key: ActionCenter.machineKey)
        }
      }
    } message: {
      Text("This permanently deletes this archive's logs, recordings, agent actions and record.")
    }
    .task(id: archive?.id) {
      guard archive != nil, fixtureDate == nil else { return }
      while !Task.isCancelled {
        archiveNow = Date()
        do { try await Task.sleep(for: .seconds(30)) } catch { return }
      }
    }
    .task(id: "\(archive?.id ?? "")|\(server.isOpen)") {
      guard readsServer, let archive, server.isOpen, let client = server.client else { return }
      do {
        let detail = try await client.archiveDetail(ArchiveDetailRequest(archive: archive.id))
        guard !Task.isCancelled else { return }
        archiveDetail = detail
        archiveError = nil
      } catch {
        guard !Task.isCancelled else { return }
        archiveError =
          (error as? ServerError)?.code == "unknown-method" ? nil : archivedReadError(error, content: "build history")
      }
    }
    .onQuitRequested {
      viewing = nil
      buildSheet = nil
    }
    .onReceive(OpenRequests.shared.$viewer) { request in
      guard access.isLocal, let request, page.apps.contains(where: { $0.path == request.workspace }) else { return }
      OpenRequests.shared.viewer = nil
      viewing = request
    }
    .onAppear {
      guard access.isLocal else { return }
      if page.isUnified || !page.apps.contains(where: { $0.path == logWorkspacePath }) { logWorkspacePath = selectedPath }
    }
    .onChange(of: selectedPath) {
      if access.isLocal && page.isUnified {
        logWorkspacePath = selectedPath
      }
    }
    .task(id: page.apps.map { "\($0.path)|\($0.finishedRunsStamp)" }.joined(separator: "\n")) {
      guard readsServer, archive == nil, access.isLocal else { return }
      if page.isUnified {
        for app in page.apps {
          let path = app.path
          if groupStats[path] != nil || stats?.path == path { try? await Task.sleep(for: .seconds(1)) }
          let result = await Result.awaiting { try await statsReader.project(workspace: path) }
          guard !Task.isCancelled else { return }
          var fetched = Fetched<ProjectStats>()
          fetched.record(result)
          groupStats[path] = fetched
        }
      } else {
        let path = workspace.path
        if stats?.path == path { try? await Task.sleep(for: .seconds(1)) }
        let result = await Result.awaiting { try await statsReader.project(workspace: path) }
        guard !Task.isCancelled else { return }
        var fetched = Fetched<ProjectStats>()
        fetched.record(result)
        stats = (path, fetched)
      }
    }
  }

  private func content(devices: [DeviceRef], focused: DeviceRef?) -> some View {
    VStack(spacing: 0) {
      HStack(spacing: Space.md) {
        if archive != nil, let archivedPage {
          ArchivedHeaderLine(environment: environment, page: archivedPage) { confirmingArchiveDelete = true }
        } else {
          WorkspaceHeaderLine(
            environment: environment, env: workspace, page: page.isUnified ? page : nil,
            openAppLogs: { app in
              logWorkspacePath = app.path
              logQuery.errorsOnly = false
              showsLogs = true
            },
            openLogs: {
              logQuery.errorsOnly = false
              showsLogs = true
            },
            openBuild: { buildSheet = $0 }
          )
        }
      }
      .padding(.horizontal, PageInset.horizontal)
      .padding(.vertical, Space.lg)
      if !access.isLocal {
        PairedOwnerLine(env: workspace)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(.horizontal, PageInset.horizontal)
          .padding(.bottom, Space.md)
      }
      let earlier = ArchivedWorkspace.newestFirst(
        archived.filter { archive in page.apps.contains { archive.isEarlierRun(of: $0.path) } })
      if archive == nil && !earlier.isEmpty {
        FlowLayout(spacing: Space.md) {
          Text("Earlier runs").foregroundStyle(Palette.secondary)
          ForEach(earlier) { archive in
            Button(archive.removedLabel(now: Date())) { openArchive(archive.id) }
              .buttonStyle(.link).help(archive.title)
          }
        }
        .font(.stim(.footnote)).padding(.horizontal, PageInset.horizontal).padding(.bottom, Space.md)
      }
      Rectangle().fill(Palette.border).frame(height: 1)
      VStack(spacing: 0) {
        Group {
          if let archive, let archivedPage {
            archiveCanvas(archive: archive, adapted: archivedPage)
          } else if page.isUnified {
            unifiedCanvas
          } else {
            canvas(devices: devices, focused: focused)
          }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Palette.text.opacity(contrast == .increased ? Opacity.tint : 0.025))
        if showsLogs {
          Rectangle().fill(Palette.border).frame(height: 1).overlay { logsResizeHandle }
          Group {
            if archivedPage?.logsExpired == true {
              InlineEmpty("Logs expired").padding(Space.xxl)
            } else if let reason = access.unavailableReason {
              InlineEmpty("Logs are not available. \(reason)").padding(Space.xxl)
            } else if !readsServer {
              InlineEmpty("Archived logs are read through stim-server.").padding(Space.xxl)
            } else {
              LogsView(
                environment: environment, env: archive == nil ? (page.isUnified ? logsApp : workspace) : nil, query: $logQuery,
                moment: $logMoment,
                page: page.isUnified ? page : nil, selectedApp: $logWorkspacePath, archive: archive
              )
              .task(id: archive == nil ? (page.isUnified ? logsApp : workspace).path : nil) {
                if archive == nil, tutorialHint?.step == "logs" {
                  TutorialViewerEvents.shared.logsOpened((page.isUnified ? logsApp : workspace).path)
                }
              }
              .frame(height: Self.clampedLogsHeight(logsHeight, contentHeight: contentHeight))
            }
          }
          .tutorialDestinationGlow(trigger: tutorialLogsHighlight)

        }
      }
      .onGeometryChange(for: CGFloat.self) {
        $0.size.height
      } action: {
        contentHeight = $0
      }
    }
  }

  static let minimumLogsHeight: CGFloat = 160
  static let defaultLogsHeight: CGFloat = 300
  private static let minimumCanvasHeight: CGFloat = 240

  static func clampedLogsHeight(_ proposed: CGFloat, contentHeight: CGFloat) -> CGFloat {
    max(minimumLogsHeight, min(contentHeight - 1 - minimumCanvasHeight, proposed))
  }

  private var logsResizeHandle: some View {
    Color.clear
      .frame(height: 8)
      .contentShape(Rectangle())
      .onHover { inside in
        if inside { NSCursor.resizeUpDown.push() } else { NSCursor.pop() }
      }
      .gesture(
        DragGesture(minimumDistance: 1, coordinateSpace: .global)
          .onChanged { drag in
            let start = logsResizeStart ?? Self.clampedLogsHeight(logsHeight, contentHeight: contentHeight)
            logsResizeStart = start
            logsHeight = Self.clampedLogsHeight(start - drag.translation.height, contentHeight: contentHeight)
          }
          .onEnded { _ in logsResizeStart = nil }
      )
      .help("Drag to resize the logs")
  }

  static func clampedInspectorWidth(_ proposed: CGFloat, detailWidth: CGFloat) -> CGFloat {
    let maximum = min(maximumInspectorWidth, detailWidth - 1 - minimumContentWidth)
    return max(minimumInspectorWidth, min(maximum, proposed))
  }

  private var resizeHandle: some View {
    Color.clear
      .frame(width: 8)
      .contentShape(Rectangle())
      .onHover { inside in
        if inside { NSCursor.resizeLeftRight.push() } else { NSCursor.pop() }
      }
      .gesture(
        DragGesture(minimumDistance: 1, coordinateSpace: .global)
          .onChanged { drag in
            let start = resizeStartWidth ?? Self.clampedInspectorWidth(inspectorWidth, detailWidth: width)
            resizeStartWidth = start
            inspectorWidth = Self.clampedInspectorWidth(start - drag.translation.width, detailWidth: width)
          }
          .onEnded { _ in resizeStartWidth = nil })
  }

  private var logsApp: Workspace {
    page.apps.first { $0.path == logWorkspacePath } ?? page.apps.first { $0.path == selectedPath } ?? workspace
  }

  @ViewBuilder private var inspectorPanel: some View {
    if page.isUnified {
      WorktreeInspector(
        environment: environment, page: page, stats: groupStats, machine: machine, sampled: sampled, history: history,
        reportsBundles: reportsBundles,
        openLogs: { app, query in
          if let app { logWorkspacePath = app.path }
          openBuildLogs(query)
        },
        openBuild: { buildSheet = $0 }
      ).frame(maxHeight: .infinity)
    } else {
      Inspector(
        environment: environment, env: workspace,
        stats: stats.flatMap { $0.path == workspace.path ? $0.fetched : nil } ?? Fetched(),
        machine: machine, usage: usage, history: history,
        reportsBundles: reportsBundles,
        openLogs: openBuildLogs,
        openBuild: { buildSheet = $0 }, archive: archivedPage
      )
      .frame(maxHeight: .infinity)
    }
  }

  private func openBuildLogs(_ query: LogQuery) {
    logQuery = query
    logMoment = nil
    showsLogs = true
  }

  private func archiveCanvas(archive: ArchivedWorkspace, adapted: ArchivedPage) -> some View {
    let recordings = (fixtureDetail ?? archiveDetail).map { _ in adapted.recordings }
    return ScrollView {
      VStack(alignment: .leading, spacing: Space.xxl) {
        if let path = adapted.replacedBy {
          Button("Replaced by \(archiveEnvironments.first(where: { $0.path == path })?.names.title ?? path)") {
            openReplacement(path)
          }.buttonStyle(.link)
        }
        SectionLabel(title: "Devices")
        if adapted.recordingsExpired {
          InlineEmpty("Recordings expired")
        }
        if readsServer {
          ArchivedReplays(archive: archive.id, recordings: recordings)
            .id("\(archive.id)|\(recordings != nil)|\(adapted.recordings.map(\.id).joined(separator: ","))")
          if recordings?.isEmpty == true && !adapted.recordingsExpired { InlineEmpty("No recordings retained") }
        } else if adapted.recordings.isEmpty {
          if !adapted.recordingsExpired { InlineEmpty("No recordings retained") }
        } else {
          ForEach(adapted.recordings) { recording in
            Card {
              VStack(alignment: .leading, spacing: Space.md) {
                SectionLabel(title: "Replay \u{00B7} \(platformName(recording.platform)) \u{00B7} \(recording.slot)")
                InlineEmpty("Recorded footage is read through stim-server.")
              }.padding(Space.xxl)
            }
          }
        }
        if let archiveError { Text(archiveError).foregroundStyle(Palette.secondary) }
      }.padding(.horizontal, PageInset.horizontal).padding(.vertical, Space.xxxl).frame(maxWidth: .infinity, alignment: .leading)
    }
  }

  private var services: (services: [WorkspaceService], controls: Bool) {
    detailServices(workspace, owner: access.owner, localServer: server.statsConnection?.client.state)
  }

  private func servicesSection(_ services: [WorkspaceService], controls: Bool) -> some View {
    let path = workspace.path
    return ServicesSection(
      services: services,
      run: fixtureServicesRun
        ?? (controls
          ? { action, service in
            try await runServerServicesAction(
              action, service: service, workspace: path, stimHome: StimHome.path(environment: await environment.value),
              connection: server.statsConnection)
          } : nil)
    )
    .id(path)
    .frame(maxWidth: Self.maximumCardWidth, alignment: .leading)
  }

  static func stoppedCardWidth(availableWidth: CGFloat, stoppedCount: Int) -> CGFloat {
    let singleColumnWidth = min(maximumCardWidth, max(0, availableWidth))
    let fitsMultiple = stoppedCount > 1 && availableWidth >= DeviceTile.stoppedMaximumWidth * 2 + Space.xl
    return fitsMultiple ? DeviceTile.stoppedMaximumWidth : singleColumnWidth
  }

  private func canvas(devices: [DeviceRef], focused: DeviceRef?) -> some View {
    let tests = workspace.tests ?? []
    let (services, servicesControls) = self.services
    return GeometryReader { geo in
      ScrollView {
        if devices.isEmpty && tests.isEmpty && services.isEmpty {
          emptyCanvas.frame(maxWidth: .infinity).padding(Space.xxxl)
        } else {
          VStack(alignment: .leading, spacing: Space.xxxl) {
            if !devices.isEmpty {
              let availableWidth = max(0, geo.size.width - PageInset.horizontal * 2)
              let cardWidth = min(Self.maximumCardWidth, availableWidth)
              let stoppedCount = devices.filter {
                DeviceTile.showsStoppedBar(
                  device: $0, owner: access.owner, workspace: workspace.path,
                  building: workspace.runningBuild(for: $0) != nil)
              }.count
              let stoppedWidth = Self.stoppedCardWidth(availableWidth: availableWidth, stoppedCount: stoppedCount)
              let cardHeight = max(0, geo.size.height - Space.xxxl * 2 - Space.huge)
              VStack(alignment: .leading, spacing: Space.md) {
                SectionLabel(title: "Devices")
                FlowLayout(spacing: Space.xl, lineSpacing: Space.xl, topAligned: true) {
                  ForEach(devices) { device in
                    tile(
                      device, focused: device.id == focused?.id, cardWidth: cardWidth, stoppedWidth: stoppedWidth,
                      cardHeight: cardHeight)
                  }
                }
              }
            }
            if !services.isEmpty {
              servicesSection(services, controls: servicesControls)
                .frame(maxWidth: .infinity, alignment: devices.isEmpty ? .center : .leading)
            }
            if !tests.isEmpty {
              TestRunsSection(runs: tests)
                .frame(maxWidth: Self.maximumCardWidth, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: devices.isEmpty ? .center : .leading)
            }
          }
          .padding(.horizontal, PageInset.horizontal).padding(.vertical, Space.xxxl)
        }
      }
    }
  }

  private var unifiedCanvas: some View {
    let devices = page.orderedDevices
    let entries = page.canvasEntries
    let tests = page.testRuns
    let (services, servicesControls) = self.services
    let target = page.canvasScrollTarget(selectedPath: selectedPath, focusedID: focusedID, devices: devices).map {
      $0 == devices.first?.id ? "devices" : $0
    }
    return GeometryReader { geo in
      ScrollViewReader { reader in
        ScrollView {
          if devices.isEmpty && tests.isEmpty && services.isEmpty {
            TimelineView(.periodic(from: .now, by: 30)) { context in
              emptyCanvas(stage: page.lead(now: context.date).stage(now: context.date))
            }.frame(maxWidth: .infinity).padding(Space.xxxl)
          } else {
            VStack(alignment: .leading, spacing: Space.xxxl) {
              if !devices.isEmpty {
                let availableWidth = max(0, geo.size.width - PageInset.horizontal * 2)
                let cardWidth = min(Self.maximumCardWidth, availableWidth)
                let stoppedCount = devices.filter {
                  DeviceTile.showsStoppedBar(
                    device: $0.device, owner: access.owner, workspace: $0.workspace.path,
                    building: $0.workspace.runningBuild(for: $0.device) != nil)
                }.count
                let stoppedWidth = Self.stoppedCardWidth(availableWidth: availableWidth, stoppedCount: stoppedCount)
                let cardHeight = max(0, geo.size.height - Space.xxxl * 2 - Space.huge)
                VStack(alignment: .leading, spacing: Space.md) {
                  SectionLabel(title: "Devices")
                  FlowLayout(spacing: Space.xl, lineSpacing: Space.xl, topAligned: true) {
                    ForEach(devices) { entry in
                      tile(
                        entry.device, focused: entry.device.id == focusedID, cardWidth: cardWidth, stoppedWidth: stoppedWidth,
                        cardHeight: cardHeight, owner: entry.workspace, project: page.subtitle(for: entry.entry, among: entries)
                      ).id(entry.id)
                    }
                  }
                }
              }
              if !services.isEmpty {
                servicesSection(services, controls: servicesControls)
                  .frame(maxWidth: .infinity, alignment: devices.isEmpty ? .center : .leading)
              }
              if !tests.isEmpty {
                TestRunsSection(runs: tests)
                  .frame(maxWidth: Self.maximumCardWidth, alignment: .leading)
                  .frame(maxWidth: .infinity, alignment: devices.isEmpty ? .center : .leading)
              }
            }
            .padding(.horizontal, PageInset.horizontal).padding(.vertical, Space.xxxl).id("devices")
          }
        }
        .onChange(of: selectedPath, initial: true) {
          if let target { reader.scrollTo(target, anchor: .top) }
        }
        .onChange(of: focusedID) {
          if devices.contains(where: { $0.workspace.path == selectedPath && $0.device.id == focusedID }), let target {
            reader.scrollTo(target, anchor: .top)
          }
        }
      }
    }
  }

  private var emptyCanvas: some View {
    TimelineView(.periodic(from: .now, by: 30)) { context in
      emptyCanvas(stage: workspace.stage(now: context.date))
    }
  }

  @ViewBuilder private func emptyCanvas(stage: WorkspaceStage) -> some View {
    if stage.label == .warming {
      VStack(spacing: Space.sm) {
        ProgressView().controlSize(.small)
        Text("Warming the workspace").font(.stim(.body)).foregroundStyle(Palette.secondary)
        if let subtitle = stage.subtitle {
          Text(subtitle).font(.stim(.footnote)).foregroundStyle(Palette.tertiary)
        }
      }
      .frame(maxWidth: 420, minHeight: 140)
      .frame(maxWidth: .infinity)
      .overlay(
        RoundedRectangle(cornerRadius: Radius.card).strokeBorder(Palette.border, style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
    } else {
      VStack(spacing: Space.lg) {
        NoDeviceArt()
        Text("No Devices").font(.stim(.headline))
        Text(
          access.isLocal
            ? "Run stim ios or stim android to launch your app." : "\(access.serverName) reports no devices for this workspace."
        )
        .foregroundStyle(Palette.secondary)
        .multilineTextAlignment(.center)
      }
      .padding(Space.huge)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .id(workspace.path)
    }
  }

  private func tile(
    _ device: DeviceRef, focused: Bool, cardWidth: CGFloat, stoppedWidth: CGFloat, cardHeight: CGFloat,
    owner: Workspace? = nil, project: String? = nil
  ) -> some View {
    let workspace = owner ?? self.workspace
    let canControl = OwnedDevice(owner: access.owner, ref: device).offersControl(
      link: access.isLocal ? server.link : access.link, now: Date())
    let build = workspace.runningBuild(for: device)
    let status = DeviceTileStatus(device: device, canControl: canControl, building: build != nil)
    let tile = DeviceTile(
      device: device, owner: access.owner, screenHeight: 900, workspace: workspace.path, project: project,
      build: build,
      usage: device.isRunning ? workspace.usage(of: device, machine: machine) : nil,
      presence: workspace.appPresence(device),
      showsCovers: true,
      focused: focused,
      status: status,
      maxWidth: cardWidth, stoppedMaxWidth: stoppedWidth, maxCardHeight: cardHeight,
      showsScreen: viewing?.id != device.id || viewing?.workspace != workspace.path,
      onBuildLogs: access.isLocal ? desktopBuildLogs(device, workspace: workspace.path) : nil, clickThrough: true
    )
    return
      tile
      .background {
        Button {
          focusedID = device.id
          viewing = ViewedDevice(id: device.id, workspace: workspace.path)
        } label: {
          Color.clear.contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(status.headerAction == nil || (!access.isLocal && !OwnedDevice(owner: access.owner, ref: device).isInteractive))
        .help(
          status.headerAction == nil
            ? ""
            : canControl && device.isApkSim
              ? "Control \(device.label)"
              : canControl ? "Control \(device.label) or replay what it recorded" : "View \(device.label)"
        )
        .accessibilityLabel(status.headerAction.map { "\($0.rawValue) \(device.label)" } ?? device.label)
      }
      .frame(width: tile.showsStoppedBar ? min(stoppedWidth, cardWidth) : cardWidth)
  }

  private func desktopBuildLogs(_ device: DeviceRef, workspace path: String) -> (() -> Void)? {
    guard let build = device.desktopBuild,
      let query = LogQuery.build(
        platform: device.platform, slot: "default", startedAt: build.startedAt, finishedAt: build.finishedAt)
    else { return nil }
    return {
      logWorkspacePath = path
      openBuildLogs(query)
    }
  }

  /// Shows the agent source of `slot` in the logs drawer, scrolled to `at` when given.
  private func revealAgentActions(slot: String, at: Double?) {
    logQuery = LogQuery()
    logQuery.sources = [.agent]
    logQuery.slot = slot
    logQuery.minimumLevel = .debug
    logQuery.errorsOnly = false
    logQuery.search = ""
    showsLogs = true
    logMoment = at.map { LogMoment(at: $0) }
  }
}

struct ViewedDevice: Identifiable {
  var id: String
  var workspace: String
}
