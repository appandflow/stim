import EmulatorFrames
import SimulatorFrames
import StimKit
import StimStores
import SwiftUI
import WebFrames
import WebKit

struct DeviceTile: View {
  var device: DeviceRef
  var owner: ServerOwner = .local
  var hostedPreview: PhysicalScreen? = nil
  var screenHeight: CGFloat
  var interactive = false
  var workspace: String?
  var project: String? = nil
  var build: Build? = nil
  /// The device's replay through stim-server, where the tile offers one.
  var replay: ReplayController? = nil
  /// Whether `replay` shows recorded footage instead of the live screen.
  var replaying = false
  var usage: WorkspaceUsage? = nil
  var presence: AppPresence? = nil
  var showsCovers = false
  var focused = false
  var status: DeviceTileStatus? = nil
  /// The device viewer's canvas: only the screen, with the device's buttons below it, and Run on a stopped device.
  /// A tile without it is a preview card with no controls.
  var viewer = false
  /// The card's maximum width, or the viewer's screen width limit; the screen shrinks below `screenHeight` to fit.
  var maxWidth: CGFloat? = nil
  var stoppedMaxWidth: CGFloat = DeviceTile.stoppedMaximumWidth
  var maxCardHeight: CGFloat? = nil
  /// False while the device's viewer is open, so the tile does not stream a second copy of its screen.
  var showsScreen = true
  var pausesWhenOffscreen = false
  var embedded = false
  var highlightsHeaderOnHover = false
  var pixelScale: CGFloat? = nil
  var framePixelsPerUnit: CGFloat = 1
  /// A physical device's stream stopped taking input.
  var onControlLost: () -> Void = {}
  var onInput: (() -> Void)?
  /// The window choice a macOS app's tile menu shares with the viewer's toolbar; the tile keeps its own when nil.
  var windowChoice: MacosWindowChoice? = nil
  /// Shows a macOS app's build logs.
  var onBuildLogs: (() -> Void)? = nil
  /// The tile sits over a button that opens its viewer: clicks go through to it, except on the stopped bar and the
  /// "..." menu, which only such a tile has.
  var clickThrough = false
  @StateObject private var ownWindowChoice = MacosWindowChoice()
  @StateObject private var serverClipboard = ServerClipboard()
  @Environment(\.displayScale) private var displayScale
  @Environment(\.colorSchemeContrast) private var contrast
  @State private var isOnscreen = false
  @State private var hovering = false
  @State private var pixelSizes: [UInt32: CGSize] = [:]
  @State private var frameSizes: [UInt32: CGSize] = [:]
  @State private var frameRevision = 0
  @State private var screenIDs: [UInt32] = [1]
  @State private var lit: [UInt32: Bool] = [:]
  @State private var folding = false
  @State private var hingeAvailable = false
  @State private var observedHingeAngle: Double?
  @State private var hingeEditing = false
  @State private var showsHingeAngle = false
  @State private var showsSimulatorOptions = false
  @State private var windowState = ClipboardSync.WindowState.hidden
  @State private var clipboardSync = ClipboardSync()
  @AppStorage(AppPreferences.Key.syncsClipboard) private var syncsClipboard = true
  @AppStorage(AppPreferences.Key.streamQuality) private var preferredQuality = StreamQuality.standard
  @State private var viewerQuality: StreamQuality?
  @State private var hingeAngle = 180.0
  @State private var postureTarget: DuoPosture?
  @State private var rotateFailed = false
  @State private var clipboardRequest: ClipboardRequest?
  @State private var clipboardError: String?
  @State private var clipboardReadFailed = false
  @State private var clipboardNotice: String?
  @State private var foldError: String?
  @State private var emulatorPosture: EmulatorPosture?
  @State private var postureFailed = false
  @State private var replaySize: CGSize?
  @State private var headerHeight: CGFloat = 0
  @State private var controlsHeight: CGFloat = 44
  @State private var simulatorButtons = SimulatorButtons()
  @State private var duoFrame = SimulatorDuoFrame()
  @State private var emulatorButtons = EmulatorButtons()
  @EnvironmentObject private var actions: ActionCenter

  private var screenPadding: CGFloat {
    let height = min(screenHeight, maxCardHeight.map { max(0, $0 - headerHeight - 1) } ?? screenHeight)
    let small = height <= TileSize.small.screenHeight || maxWidth.map { $0 <= Self.minimumWidth } == true
    if framed { return 0 }
    return !viewer && small ? Space.sm : Space.lg
  }
  static let minimumWidth: CGFloat = 240
  static let stoppedMaximumWidth: CGFloat = 420

  private var owned: OwnedDevice { OwnedDevice(owner: owner, ref: device) }

  var body: some View {
    Group {
      if viewer { canvas } else { card }
    }
    .onAppear { isOnscreen = true }
    .onDisappear { isOnscreen = false }
    .onChange(of: owned.streamID) { _, _ in
      frameSizes = [:]
    }
  }

  private var canvas: some View {
    VStack(spacing: Space.lg) {
      if let workspace, showsStoppedBar, !replaying {
        Card(clipsContent: false) {
          stoppedBar(runCommand(for: device, cwd: workspace))
            .frame(maxWidth: 420)
        }
      } else {
        Group {
          if replaying, let replay {
            ReplayScreen(controller: replay) { replaySize = $0 }
              .frame(width: replayWidth)
              .padding(screenPadding)
              .frame(height: fittedHeight)
          } else {
            screen
              .frame(width: width, height: fittedHeight)
              .overlay { screenCover }
          }
        }
        .background(framed ? Color.clear : Media.screen)
        .clipShape(RoundedRectangle(cornerRadius: framed ? 0 : Radius.card))
        .overlay {
          if !framed { RoundedRectangle(cornerRadius: Radius.card).strokeBorder(frameColor, lineWidth: frameWidth) }
        }
        if interactive, Self.hasButtons(owned) {
          buttonBar
        } else if frameOption != nil {
          controlGroup { optionsButton }
            .onGeometryChange(for: CGFloat.self, of: { $0.size.height }, action: { controlsHeight = $0 })
        } else if offersStreamQuality || offersServerClipboard {
          controlGroup {
            if offersServerClipboard { optionsButton }
            if offersStreamQuality { qualityButton }
          }
          .onGeometryChange(for: CGFloat.self, of: { $0.size.height }, action: { controlsHeight = $0 })
        }
      }
    }
    .task(id: dualSimulatorUDID) {
      hingeAvailable = false
      guard let udid = dualSimulatorUDID else { return }
      while !Task.isCancelled {
        let available = await SimulatorPosture.isAvailableBounded(udid: udid)
        guard !Task.isCancelled else { return }
        hingeAvailable = available
        if hingeAvailable { return }
        try? await Task.sleep(for: .seconds(10))
      }
    }
    .task(id: hingeAvailable ? dualSimulatorUDID : nil) {
      observedHingeAngle = nil
      guard hingeAvailable, let udid = dualSimulatorUDID else { return }
      while !Task.isCancelled {
        var received = false
        for await angle in SimulatorHingeAngle.angles(udid: udid) {
          observedHingeAngle = angle
          received = true
        }
        observedHingeAngle = nil
        guard !Task.isCancelled, received else {
          return
        }
        try? await Task.sleep(for: .seconds(0.5))
      }
    }
    .onChange(of: observedHingeAngle) { _, angle in
      if !hingeEditing, let angle { hingeAngle = angle }
    }
    .onChange(of: simulatorOptionsUDID) { _, _ in showsSimulatorOptions = false }
    .onChange(of: clipboardTarget) { _, _ in
      clipboardRequest = nil
      clipboardError = nil
      clipboardNotice = nil
      clipboardReadFailed = false
      clipboardSync = ClipboardSync()
    }
    .task(id: clipboardNotice) {
      guard clipboardNotice != nil else { return }
      try? await Task.sleep(for: .seconds(8))
      if !Task.isCancelled { clipboardNotice = nil }
    }
    .overlay(alignment: .top) {
      if let clipboardNotice {
        Text(clipboardNotice)
          .font(.stim(.caption))
          .padding(.horizontal, Space.md)
          .padding(.vertical, Space.xs)
          .background(Palette.surface, in: Capsule())
          .overlay(Capsule().strokeBorder(Palette.border))
          .padding(.top, Space.sm)
          .allowsHitTesting(false)
          .accessibilityLabel(clipboardNotice)
      }
    }
    .onChange(of: syncsClipboard) { _, _ in clipboardSync = ClipboardSync() }
    .background(WindowStateReader { windowState = $0 })
    .task(id: clipboardSyncID) {
      guard let id = clipboardSyncID else { return }
      await syncClipboard(id)
    }
    .task(id: clipboardRequest) {
      guard let request = clipboardRequest, request.target == clipboardTarget else { return }
      defer { if clipboardRequest == request { clipboardRequest = nil } }
      let pasted = await pasteToDevice(request.text)
      guard !Task.isCancelled, request.target == clipboardTarget else { return }
      if let failure = pasted.failure {
        clipboardError = failure
      } else if case .ios = device, !pasted.typed {
        clipboardNotice = "If nothing appears, tap the paste suggestion on the device."
      }
    }
    .alert("Clipboard Transfer", isPresented: Binding(get: { clipboardError != nil }, set: { if !$0 { clipboardError = nil } })) {
      Button("OK", role: .cancel) { clipboardError = nil }
    } message: {
      Text(clipboardError ?? "")
    }
  }

  private var frameColor: Color {
    if case .remote = device { return Palette.info }
    return interactive ? Palette.accent : Palette.border
  }

  private var frameWidth: CGFloat {
    if case .remote = device { return 2 }
    return interactive ? 2 : 1
  }

  /// Whether the viewer offers hardware controls below the device's screen.
  static func hasButtons(_ device: OwnedDevice) -> Bool {
    switch device.ref {
    case .ios: return device.ref.isRunning && device.localSimulatorUDID != nil
    case .android:
      return device.owner.isLocal && !device.ref.isApkSim && device.ref.isRunning && !device.ref.isPhysical
        && device.ref.hostedMachine == nil
    case .web, .remote, .macos, .windows, .linux: return false
    }
  }

  @ViewBuilder private var cardMedia: some View {
    if replaying, let replay {
      ReplayScreen(controller: replay) { replaySize = $0 }
        .frame(width: replayWidth)
        .padding(screenPadding)
        .frame(height: fittedHeight)
        .frame(maxWidth: .infinity)
        .background(Media.screen)
    } else if let workspace, showsStoppedBar {
      stoppedBar(runCommand(for: device, cwd: workspace))
    } else if !showsScreen {
      placeholder("Open in the viewer")
        .frame(height: fittedHeight)
        .background(Media.screen)
    } else if pausesWhenOffscreen && !isOnscreen {
      Media.screen.frame(height: fittedHeight).frame(maxWidth: embedded ? .infinity : nil)
    } else {
      screen
        .frame(height: fittedHeight)
        .frame(maxWidth: embedded ? .infinity : nil)
        .background(Media.screen)
        .overlay { screenCover }
    }
  }

  @ViewBuilder private var card: some View {
    if embedded {
      cardMedia
    } else {
      previewCard
    }
  }

  private var previewCard: some View {
    Card {
      VStack(spacing: 0) {
        header
          .padding(CardMetrics.headerPadding)
          .background(highlightsHeaderOnHover ? (hovering ? Palette.raised : Palette.surface) : .clear)
          .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { headerHeight = $0 }
        Divider()
        cardMedia
      }
    }
    .allowsHitTesting(!clickThrough || showsStoppedBar)
    .overlay(alignment: .topTrailing) {
      if hasMenu, let workspace {
        DeviceTileMenu(
          device: device, owner: owner, workspace: workspace, building: build != nil, choice: choice, openBuildLogs: onBuildLogs
        )
        .padding(.trailing, CardMetrics.headerPadding)
        .padding(.top, CardMetrics.headerPadding + 2)
      }
    }
    .overlay {
      RoundedRectangle(cornerRadius: Radius.card)
        .strokeBorder(
          Palette.secondary.opacity(highlightsHeaderOnHover && hovering ? 0.5 : 0),
          lineWidth: 1.5
        )
        .allowsHitTesting(false)
    }
    .shadow(
      color: Palette.shadow.opacity(highlightsHeaderOnHover && hovering ? 0.12 : 0),
      radius: 12,
      y: 4
    )
    .animation(.easeOut(duration: 0.15), value: hovering)
    .onHover { hovering = $0 }
    .overlay {
      if case .remote = device {
        RoundedRectangle(cornerRadius: Radius.card).strokeBorder(Palette.info, lineWidth: 2)
      } else if interactive {
        RoundedRectangle(cornerRadius: Radius.card).strokeBorder(Palette.accent, lineWidth: 2)
      } else if focused {
        RoundedRectangle(cornerRadius: Radius.card).strokeBorder(Palette.accent.opacity(0.32), lineWidth: 1)
      }
    }
    .frame(
      width: showsStoppedBar ? min(maxWidth ?? stoppedMaxWidth, stoppedMaxWidth) : min(maxWidth ?? width, width)
    )
  }

  private var hasStaticHeaderMeta: Bool {
    if case .web(let browser) = device, browser.pageFailed { return true }
    if isPhysical { return true }
    if let usage, !usage.isEmpty { return true }
    if duoPosture?.label != nil || emulatorPosture?.label != nil { return true }
    return false
  }

  private func headerMeta(activity badge: ActivityBadge?, now: Date) -> some View {
    FlowLayout(spacing: Space.sm) {
      if let badge {
        activityChip(badge)
      }
      if case .web(let browser) = device, browser.pageFailed {
        Pill(tone: .warning) { Text("Page failed to load") }
          .help(browser.page?.error ?? "The page's latest load failed.")
      }
      if isPhysical {
        Pill { Text("Physical") }
          .help(
            device.platform == "ios"
              ? "A device Stim uses through this workspace's lease and never owns. Its screen is view only."
              : "A device Stim uses through this workspace's lease and never owns.")
        if let expires = device.leaseExpiresAt {
          Pill("Leased \u{00B7} \(Format.duration(expires.timeIntervalSince(now))) left")
            .help("This workspace's lease ends at \(expires.formatted(date: .omitted, time: .shortened)).")
        }
      }
      if let usage, !usage.isEmpty {
        HStack(spacing: Space.md) { UsageFigures(usage: usage) }
          .font(.stim(.caption))
          .accessibilityElement(children: .combine)
      }
      if let posture = duoPosture?.label ?? emulatorPosture?.label {
        Pill { Text(posture) }.help("Current posture")
      }
    }
  }

  private var header: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: Space.md) {
        StatusDot(
          color: device.isRunning ? Palette.success : Palette.tertiary, filled: device.isRunning,
          label: "State: \(device.state)"
        )
        .contentShape(Circle())
        .help("State: \(device.state)")
        ViewThatFits(in: .horizontal) {
          HStack(spacing: Space.xs) {
            Text(device.label).font(.stim(.callout, weight: .semibold))
            if let detail = device.detail {
              Text(detail).font(.stim(.callout)).foregroundStyle(Palette.secondary)
            }
          }
          Text(device.label).font(.stim(.callout, weight: .semibold))
        }
        .help(identity)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(identity)
        .lineLimit(viewer ? 1 : 2)
        .layoutPriority(1)
        Spacer(minLength: 8)
        if !viewer, let action = status?.headerAction {
          Label(action.rawValue, systemImage: action == .control ? "cursorarrow.rays" : "arrow.up.right")
            .font(.stim(.callout, weight: .semibold))
            .foregroundStyle(Palette.primary)
            .lineLimit(1)
            .fixedSize()
            .accessibilityHidden(true)
            .tutorialAnchor(.deviceControl, workspace: workspace)
        }
        if case .remote = device {
          Pill(tone: .warning) { Text("billable") }
            .help("This remote session is billed while it runs.")
        }
        if hasMenu {
          Color.clear.frame(width: 24, height: 20)
        }
      }
      if device.placement != nil {
        DevicePlacementView(device: device)
          .padding(.top, Space.sm)
      }
      if let project {
        Text(project)
          .font(.stim(.footnote))
          .foregroundStyle(Palette.secondary)
          .padding(.top, Space.sm)
      }
      if hasStaticHeaderMeta || device.activity != nil {
        TimelineView(.periodic(from: .now, by: 30)) { context in
          let badge = ActivityBadge(
            device.activity, screenChangedAt: owned.activityKey.flatMap(ScreenActivity.shared.lastChange),
            now: context.date)
          let showsActivity = badge != nil && badge?.driverTool == nil
          if showsActivity || hasStaticHeaderMeta {
            headerMeta(activity: showsActivity ? badge : nil, now: context.date)
              .padding(.top, Space.sm)
          }
        }
      }
    }
  }

  private func frameSize(_ screenID: UInt32) -> CGSize? {
    if let size = frameSizes[screenID] { return size }
    guard viewer, screenID == 1, device.formFactor != .dual else { return nil }
    switch device {
    case .ios(_, let sim) where !sim.physical && device.isRunning:
      return owned.localSimulatorUDID.flatMap { SimulatorDisplayView.frameSize(udid: $0) }
    case .android(_, let avd)
    where avd.owned && !avd.physical && avd.host == nil && device.isRunning && owned.localEmulatorSerial != nil:
      return EmulatorDisplayView.frameSize(avdName: avd.name)
    default: return nil
    }
  }

  private var canShowFrame: Bool { viewer && !replaying && frameSize(1) != nil }
  private var framed: Bool { canShowFrame && showsDeviceFrame }

  private var showsDeviceFrame: Bool {
    _ = frameRevision
    return DeviceFramePreference.isOn(device.frameType)
  }

  private var frameOption: DeviceFrameOption? {
    guard viewer, !replaying, device.isRunning else { return nil }
    switch device {
    case .ios(_, let sim) where !sim.physical && owned.localSimulatorUDID != nil: break
    case .android(_, let avd) where avd.owned && !avd.physical && owned.localEmulatorSerial != nil: break
    default: return nil
    }
    return DeviceFrameOption(
      isOn: Binding(
        get: { showsDeviceFrame },
        set: {
          DeviceFramePreference.set($0, device.frameType)
          frameRevision += 1
        }),
      unavailableReason: frameSize(1) != nil ? nil : frameUnavailableReason)
  }

  private var frameUnavailableReason: String {
    if device.formFactor == .dual {
      if let reason = DuoModelAsset.unavailableReason { return reason }
      if observedHingeAngle == nil {
        return "The hinge angle of this simulator cannot be read, so the Duo frame cannot be posed."
      }
    }
    return "No installed device frame matches this device."
  }

  private var streamQuality: StreamQuality { viewer ? viewerQuality ?? preferredQuality : .standard }

  private var offersStreamQuality: Bool {
    guard device.platform != "windows", device.platform != "linux", viewer, !replaying, !showsStoppedBar, workspace != nil,
      hostedPreview == nil
    else {
      return false
    }
    return device.isApkSim || device.hostedMachine != nil || isPhysical
      || !owner.isLocal && ["ios", "android"].contains(device.platform)
  }

  private var qualityButton: some View {
    let high = streamQuality == .high
    return Button(
      "High stream quality", systemImage: high ? "speedometer" : "gauge.with.dots.needle.33percent"
    ) { viewerQuality = high ? .standard : .high }
    .labelStyle(.iconOnly)
    .buttonStyle(DeviceControlButtonStyle())
    .foregroundStyle(high ? Palette.accent : Palette.primary)
    .help(
      high ? "High quality: 60 fps. Click for Standard." : "Standard quality: 30 fps. Click for High, which uses more bandwidth."
    )
    .accessibilityValue(high ? "On" : "Off")
  }

  private var optionsButton: some View {
    Button(offersServerClipboard ? "Device Options" : "Simulator Options", systemImage: "slider.horizontal.3") {
      showsSimulatorOptions = true
    }
    .labelStyle(.iconOnly)
    .buttonStyle(DeviceControlButtonStyle())
    .help(offersServerClipboard ? "Clipboard settings" : "Display, appearance, accessibility and clipboard settings")
    .popover(isPresented: $showsSimulatorOptions) {
      if let udid = simulatorOptionsUDID {
        SimulatorOptionsView(
          udid: udid, canControl: simulatorOptionsUDID == udid, clipboard: clipboardOptions(dismiss: $showsSimulatorOptions),
          frame: frameOption, audio: simulatorAudioTarget, tools: deviceToolsView
        )
        .id(udid)
      } else {
        EmulatorOptionsView(
          title: optionsTitle, clipboard: clipboardOptions(dismiss: $showsSimulatorOptions), frame: frameOption,
          audio: emulatorAudioTarget, tools: deviceToolsView)
      }
    }
  }

  private var deviceToolsView: DeviceToolsView? {
    guard owner.isLocal, viewer, interactive, !replaying, device.isRunning, let workspace else { return nil }
    let platform: String
    switch device {
    case .ios(_, let sim) where sim.owned && !sim.physical && device.localSimulatorUDID != nil: platform = "ios"
    case .android(_, let avd) where avd.owned && !avd.physical && device.localEmulatorSerial != nil: platform = "android"
    default: return nil
    }
    let slot = device.slot
    return DeviceToolsView(platform: platform) { [actions] tool in
      try await actions.deviceTool(tool, platform: platform, slot: slot, cwd: workspace)
    }
  }

  private var optionsTitle: String {
    if offersServerClipboard { return "Device options" }
    if case .android = device { return "Emulator options" }
    return "Simulator Options"
  }

  private var simulatorAudioTarget: DeviceAudioTarget? {
    guard case .ios(_, let sim) = device, sim.owned, let udid = simulatorOptionsUDID else { return nil }
    return .simulator(udid)
  }

  private var emulatorAudioTarget: DeviceAudioTarget? {
    guard viewer, interactive, !replaying, device.isRunning,
      case .android(_, let avd) = device, avd.owned, !avd.physical,
      let serial = owned.localEmulatorSerial
    else { return nil }
    return .emulator(serial: serial, avdName: avd.name)
  }

  private var buttonBar: some View {
    FlowLayout(spacing: Space.sm, lineSpacing: Space.sm, centered: true) {
      controlGroup {
        switch device {
        case .ios:
          hardwareButton("Home", systemImage: "circle") { simulatorButtons.press(.home) }
          hardwareButton("Lock", systemImage: "lock") { simulatorButtons.press(.lock) }
        case .android:
          hardwareButton("Home", systemImage: "circle") { emulatorButtons.press(.home) }
          hardwareButton("Back", systemImage: "chevron.backward") { emulatorButtons.press(.back) }
          hardwareButton("Apps", systemImage: "square.on.square") { emulatorButtons.press(.apps) }
          hardwareButton("Lock", systemImage: "lock") { emulatorButtons.press(.lock) }
        case .web, .remote, .macos, .windows, .linux:
          EmptyView()
        }
      }
      controlGroup {
        rotateButton(clockwise: false)
        rotateButton(clockwise: true)
      }
      if device.formFactor == .dual, screenIDs.count > 1, case .ios(_, let sim) = device, owned.localSimulatorUDID != nil {
        if hingeAvailable {
          controlGroup {
            ForEach(DuoPosture.allCases, id: \.self) { postureButton($0, udid: sim.udid) }
            hingeAngleControl(udid: sim.udid)
          }
        } else if SimulatorFold.isAvailable {
          controlGroup { foldButton(udid: sim.udid) }
        }
      }
      if let emulatorPosture, case .android = device, let serial = owned.localEmulatorSerial {
        controlGroup { postureMenu(serial: serial, current: emulatorPosture) }
      }
      if simulatorOptionsUDID != nil || frameOption != nil { controlGroup { optionsButton } }
    }
    .frame(width: maxWidth)
    .onGeometryChange(for: CGFloat.self, of: { $0.size.height }, action: { controlsHeight = $0 })
  }

  @ViewBuilder private func controlGroup<Content: View>(@ViewBuilder content: () -> Content) -> some View {
    let group = HStack(spacing: Space.xxs, content: content).padding(Space.xs)
    #if compiler(>=6.2)
      if #available(macOS 26, *) {
        group.glassEffect(.regular, in: Capsule())
      } else {
        group.background(Palette.surface, in: Capsule()).overlay(Capsule().strokeBorder(Palette.border))
      }
    #else
      group.background(Palette.surface, in: Capsule()).overlay(Capsule().strokeBorder(Palette.border))
    #endif
  }

  private func hardwareButton(_ title: String, systemImage: String, action: @escaping () -> Void) -> some View {
    Button(title, systemImage: systemImage, action: action)
      .labelStyle(.iconOnly)
      .buttonStyle(DeviceControlButtonStyle())
      .disabled(!interactive)
      .help(interactive ? "Press the device's \(title) button" : "Control the device to press its \(title) button")
      .accessibilityLabel("Press \(title)")
  }

  private var isPhysical: Bool { device.isPhysical }

  private var hasMenu: Bool {
    clickThrough && !viewer && workspace != nil && DeviceTileMenu.applies(to: device, owner: owner)
  }

  private var buildCovered: Bool {
    showsCovers && !interactive && build != nil && device.app?.state != "running"
  }

  @ViewBuilder private var screenCover: some View {
    if !showsCovers || interactive || (build != nil && !buildCovered) {
      EmptyView()
    } else if let build {
      BuildCover(
        build: build, opaque: !device.isRunning,
        heading: status?.phase == .hostedStarting && build.phase != "wait" ? status?.message : nil)
    } else if let status, status.phase != .shutDown, let message = status.message {
      statusCover(message, progress: status.showsProgress)
    } else if presence == AppPresence.none {
      coverMessage("No app installed", "Fix the build and run it again")
    }
  }

  private func statusCover(_ message: String, progress: Bool) -> some View {
    VStack(spacing: Space.sm) {
      if progress { StimProgressBar(value: nil).controlSize(.small).frame(maxWidth: 160) }
      Text(message).font(.stim(.callout)).foregroundStyle(.white.opacity(0.85))
    }
    .multilineTextAlignment(.center)
    .padding()
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(Media.screen)
    .allowsHitTesting(false)
  }

  private func coverMessage(_ title: String, _ subtitle: String) -> some View {
    VStack(spacing: Space.xs) {
      Text(title).font(.stim(.callout)).foregroundStyle(.white.opacity(0.85))
      if !subtitle.isEmpty { Text(subtitle).font(.stim(.caption)).foregroundStyle(.white.opacity(0.55)) }
    }
    .multilineTextAlignment(.center)
    .padding()
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(Media.screen.opacity(0.85))
    .allowsHitTesting(false)
  }

  static func showsStoppedBar(
    device: DeviceRef, owner: ServerOwner, workspace: String?, building: Bool
  ) -> Bool {
    if case .remote = device { return false }
    if !owner.isLocal, workspace != nil { return false }
    if device.isPhysical || device.hostedMachine != nil, workspace != nil { return false }
    return !device.isRunning && !building && !["Booting", "unknown"].contains(device.state)
  }

  var showsStoppedBar: Bool {
    Self.showsStoppedBar(device: device, owner: owner, workspace: workspace, building: build != nil)
  }

  private func stoppedBar(_ run: StimCommand?) -> some View {
    HStack(spacing: Space.md) {
      if !viewer {
        Image(systemName: "power").foregroundStyle(Palette.secondary).accessibilityHidden(true)
      }
      Text(
        device.isApkSim || device.platform == "windows" || device.platform == "linux"
          ? "\(device.isApkSim ? "APKSim" : platformName(device.platform)) app: \(device.state)"
          : viewer
            ? (device.platform == "web"
              ? "Closed. Run stim web to open the page again."
              : status?.phase == .missing
                ? (status?.message ?? "")
                : run.map { _ in "Not running. Run to boot the device and install the app." }
                  ?? (isPhysical ? "Not connected." : "Shut down. Stim does not boot a device it does not own."))
            : (device.platform == "web"
              ? "Closed."
              : status?.phase == .missing
                ? (status?.message ?? "") : run == nil ? "Shut down. Not owned by Stim." : "Shut down.")
      )
      .font(.stim(.callout))
      .foregroundStyle(Palette.secondary)
      .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 0)
      if let run {
        DeviceRunButton(
          device: device, workspace: run.cwd,
          title: viewer || device.isApkSim || device.desktopBuild != nil ? "Run" : device.platform == "web" ? "Open" : "Boot",
          present: !viewer && device.platform == "web")
      }
    }
    .frame(minHeight: viewer ? nil : 24)
    .padding(.horizontal, CardMetrics.headerPadding)
    .padding(.vertical, Space.lg)
    .background(viewer ? Color.clear : Palette.text.opacity(contrast == .increased ? Opacity.tint : 0.025))
  }

  @ViewBuilder private func activityChip(_ badge: ActivityBadge) -> some View {
    let basis = device.activity.map { "stim status activity: \($0.basis.joined(separator: ", "))" } ?? ""
    switch badge {
    case .driven:
      EmptyView()
    case .idle:
      Pill(tone: .neutral) { Text(badge.text) }.help(basis)
    case .unknown:
      Pill(tone: .warning) { Text(badge.text) }.help(basis)
    }
  }

  private func rotateButton(clockwise: Bool) -> some View {
    Button {
      Task {
        switch device {
        case .ios(_, let sim):
          rotateFailed = !(await SimulatorRotation.rotateBounded(udid: sim.udid, clockwise: clockwise))
        case .android:
          guard let serial = owned.localEmulatorSerial else { return }
          rotateFailed = !(await EmulatorRotation.rotate(serial: serial, clockwise: clockwise))
        case .remote, .web, .macos, .windows, .linux: break
        }
      }
    } label: {
      Image(systemName: clockwise ? "rotate.right" : "rotate.left")
    }
    .buttonStyle(DeviceControlButtonStyle())
    .help(rotateFailed ? "The last rotation did not reach the device." : clockwise ? "Rotate right" : "Rotate left")
    .accessibilityLabel(clockwise ? "Rotate right" : "Rotate left")
  }

  private func foldButton(udid: String) -> some View {
    let action = posture == "Folded" ? "Unfold" : posture == "Unfolded" ? "Fold" : "Fold / Unfold"
    let title = folding ? "Folding" : foldError == nil ? action : "\(action) failed, retry"
    return Button(title, systemImage: foldError == nil ? "rectangle.split.2x1" : "exclamationmark.triangle") {
      folding = true
      Task {
        foldError = await SimulatorFold.toggle(udid: udid)
        folding = false
      }
    }
    .labelStyle(.iconOnly)
    .buttonStyle(DeviceControlButtonStyle())
    .disabled(folding)
    .help(
      foldError.map { "\(title): \($0)" } ?? "\(title): sweeps the hinge to the other posture, which lights the other screen.")
  }

  private func postureButton(_ target: DuoPosture, udid: String) -> some View {
    let selected = duoPosture == target
    let failed = foldError != nil && postureTarget == target
    return Button(target.label, systemImage: failed ? "exclamationmark.triangle" : target.systemImage) {
      guard !selected else { return }
      duoFrame.preparePostureChange()
      folding = true
      postureTarget = target
      foldError = nil
      Task {
        let from = currentHingeAngle
        foldError = await SimulatorPosture.moveBounded(udid: udid, from: from, to: target.hingeAngle)
        if foldError == nil {
          hingeAngle = target.hingeAngle
          try? await Task.sleep(for: .seconds(3))
          if let posture, (posture == "Folded") != target.isFolded {
            foldError = "The hinge moved, but the simulator did not switch screens."
          }
        }
        folding = false
      }
    }
    .labelStyle(.iconOnly)
    .buttonStyle(DeviceControlButtonStyle(active: selected))
    .disabled(folding)
    .help(
      failed
        ? "\(target.label) failed: \(foldError ?? "")"
        : "\(target.label): moves the simulated hinge to \(Int(target.hingeAngle)) degrees."
    )
    .accessibilityLabel(failed ? "\(target.label) failed, retry" : target.label)
    .accessibilityAddTraits(selected ? .isSelected : [])
  }

  private func hingeAngleControl(udid: String) -> some View {
    Button("Hinge Angle", systemImage: "angle") {
      hingeEditing = false
      hingeAngle = currentHingeAngle
      showsHingeAngle = true
    }
    .labelStyle(.iconOnly)
    .buttonStyle(DeviceControlButtonStyle())
    .help("Set the simulated hinge angle")
    .popover(isPresented: $showsHingeAngle) {
      VStack(alignment: .leading, spacing: Space.md) {
        Text("Hinge angle: \(Int(hingeAngle))\u{00B0}").monospacedDigit()
        Slider(value: $hingeAngle, in: 0...180, step: 1) { editing in
          hingeEditing = editing
          guard !editing else { return }
          let target = hingeAngle
          let from = currentHingeAngle
          guard target != from else { return }
          duoFrame.preparePostureChange()
          folding = true
          postureTarget = nil
          foldError = nil
          Task {
            foldError = await SimulatorPosture.moveBounded(udid: udid, from: from, to: target)
            folding = false
          }
        }
        .disabled(folding)
        .accessibilityLabel("Hinge Angle")
        .accessibilityValue("\(Int(hingeAngle)) degrees")
        if let foldError { Text(foldError).foregroundStyle(Palette.warning) }
      }
      .frame(width: 220)
      .padding(Space.lg)
    }
  }

  private var dualSimulatorUDID: String? {
    guard viewer, !replaying, device.isRunning, !device.isPhysical, device.formFactor == .dual,
      screenIDs.count > 1, owned.localSimulatorUDID != nil
    else { return nil }
    return owned.localSimulatorUDID
  }

  private func clipboardOptions(dismiss: Binding<Bool>) -> ClipboardOptionsView? {
    guard let target = clipboardTarget else {
      guard viewer, interactive, !replaying, case .unsupported(let reason) = serverClipboard.access else { return nil }
      return ClipboardOptionsView(paste: {}, copy: { false }, unavailableReason: reason)
    }
    return ClipboardOptionsView(
      paste: {
        dismiss.wrappedValue = false
        guard let text = NSPasteboard.general.string(forType: .string), !text.isEmpty else {
          clipboardError = "The Mac clipboard has no text to paste."
          return
        }
        clipboardRequest = ClipboardRequest(target: target, text: text)
      },
      copy: {
        let copied = await copyDeviceClipboard(target: target)
        if !copied { dismiss.wrappedValue = false }
        return copied
      })
  }

  private var offersServerClipboard: Bool {
    guard viewer, interactive, !replaying else { return false }
    return serverClipboard.access != .none
  }

  /// Where the clipboard of the viewed device lives: the simulator or emulator Desktop drives on this Mac, or the
  /// control session on stim-server.
  private enum ClipboardRoute {
    case simulator
    case emulator
    case server
  }

  private var clipboardRoute: ClipboardRoute? {
    if case .ready = serverClipboard.access { return .server }
    switch device {
    case .ios: return .simulator
    case .android: return .emulator
    default: return nil
    }
  }

  /// The failure to show, nil once the text is pasted, and whether an iOS simulator typed it instead of pasting it.
  private func pasteToDevice(_ text: String) async -> (failure: String?, typed: Bool) {
    let localFailure = "Could not paste into the device. Check that it is connected and a text field is focused."
    switch clipboardRoute {
    case .simulator:
      switch await simulatorButtons.paste(text) {
      case .typed: return (nil, true)
      case .pasted: return (nil, false)
      case .failed: return (localFailure, false)
      }
    case .emulator: return (await emulatorButtons.paste(text) ? nil : localFailure, false)
    case .server:
      do {
        return (nil, try await serverClipboard.set(text, paste: true))
      } catch is CancellationError {
        return (nil, false)
      } catch {
        return ("Could not paste into the device. \(error.localizedDescription)", false)
      }
    case nil: return (nil, false)
    }
  }

  private func copyDeviceClipboard(target: String) async -> Bool {
    let text: String?
    var failure = "Could not read the device clipboard. Check that the device is connected."
    switch clipboardRoute {
    case .simulator: text = await simulatorButtons.clipboard()
    case .emulator: text = await emulatorButtons.clipboard()
    case .server:
      do {
        text = try await serverClipboard.text()
      } catch {
        text = nil
        failure = "Could not read the device clipboard. \(error.localizedDescription)"
      }
    case nil: return false
    }
    guard target == clipboardTarget else { return false }
    guard let text else {
      clipboardError = failure
      return false
    }
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(text, forType: .string)
    return true
  }

  private var clipboardSyncID: ClipboardSyncID? {
    guard let target = clipboardTarget else { return nil }
    switch ClipboardSync.activity(enabled: syncsClipboard, hasTarget: true, window: windowState) {
    case .sync: return ClipboardSyncID(target: target, flush: false)
    case .flush: return ClipboardSyncID(target: target, flush: true)
    case .none: return nil
    }
  }

  private func copyToDevice(_ text: String) async -> Bool {
    switch clipboardRoute {
    case .simulator: return await simulatorButtons.setClipboard(text)
    case .emulator: return await emulatorButtons.setClipboard(text)
    case .server:
      do {
        try await serverClipboard.set(text, paste: false)
        return true
      } catch {
        if !Task.isCancelled, shouldReport(error) {
          clipboardNotice = "Clipboard not synced. \(error.localizedDescription)"
        }
        return false
      }
    case nil: return false
    }
  }

  private func readDeviceClipboard() async -> String? {
    switch clipboardRoute {
    case .simulator: return await simulatorButtons.clipboard()
    case .emulator: return await emulatorButtons.clipboard()
    case .server:
      do {
        let text = try await serverClipboard.text()
        clipboardReadFailed = false
        return text
      } catch {
        if !Task.isCancelled, !clipboardReadFailed, shouldReport(error) {
          clipboardReadFailed = true
          clipboardNotice = "Device clipboard not read. \(error.localizedDescription)"
        }
        return nil
      }
    case nil: return nil
    }
  }

  /// A busy connection or a control session that just ended says nothing the user can act on, and a cancelled
  /// request is the user moving on.
  private func shouldReport(_ error: Error) -> Bool {
    if error is CancellationError { return false }
    guard let error = error as? ServerError else { return true }
    return !["limit-exceeded", "not-connected"].contains(error.code)
  }

  private var macChangedSinceLastLook: Bool {
    clipboardSync.macChangeCount.map { $0 != NSPasteboard.general.changeCount } ?? false
  }

  private func pullFromDevice(_ id: ClipboardSyncID) async {
    let text = await readDeviceClipboard()
    guard !Task.isCancelled, id.target == clipboardTarget, !macChangedSinceLastLook,
      let text = clipboardSync.textForMac(deviceText: text)
    else { return }
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(text, forType: .string)
    NSPasteboard.general.setData(Data(), forType: NSPasteboard.PasteboardType(ClipboardSync.transientType))
    clipboardSync.didCopyToMac(text, changeCount: NSPasteboard.general.changeCount)
  }

  /// While the window is key: the Mac pasteboard is checked every second and the device's every other second. A window
  /// that just stopped being key gets one last read of the device, so text copied there reaches the Mac.
  private func syncClipboard(_ id: ClipboardSyncID) async {
    if id.flush {
      await pullFromDevice(id)
      return
    }
    var tick = 0
    var becameKey = true
    while !Task.isCancelled, id.target == clipboardTarget {
      let board = NSPasteboard.general
      var pushed = false
      if becameKey || board.changeCount != clipboardSync.macChangeCount {
        let types = (board.types ?? []).map(\.rawValue)
        let snapshot = PasteboardSnapshot(
          changeCount: board.changeCount, types: types,
          text: types.contains(NSPasteboard.PasteboardType.string.rawValue) ? board.string(forType: .string) : nil)
        if let text = clipboardSync.textForDevice(snapshot, becameKey: becameKey) {
          if await copyToDevice(text), id.target == clipboardTarget {
            clipboardSync.didCopyToDevice(text)
            pushed = true
          }
        }
      }
      if !pushed, becameKey || tick % 2 == 0 { await pullFromDevice(id) }
      becameKey = false
      tick += 1
      try? await Task.sleep(for: .seconds(1))
    }
  }

  private var clipboardTarget: String? {
    guard viewer, interactive, !replaying, device.isRunning else { return nil }
    if case .ready(let session) = serverClipboard.access { return "server \(session)" }
    switch device {
    case .ios(_, let sim) where sim.owned: return owned.localSimulatorUDID
    case .android(_, let avd) where avd.owned && !avd.physical && avd.host == nil: return owned.localEmulatorSerial
    default: return nil
    }
  }

  private var simulatorOptionsUDID: String? {
    guard viewer, interactive, !replaying, device.isRunning, case .ios = device, owned.localSimulatorUDID != nil else {
      return nil
    }
    return owned.localSimulatorUDID
  }

  private var currentHingeAngle: Double {
    if let observedHingeAngle { return observedHingeAngle }
    guard let udid = owned.localSimulatorUDID else { return 180 }
    return SimulatorPosture.estimatedAngle(udid: udid, folded: posture.map { $0 == "Folded" })
  }

  private var duoPosture: DuoPosture? {
    guard let posture, case .ios = device else { return nil }
    if let observedHingeAngle {
      return DuoPosture.allCases.first { $0.hingeAngle == observedHingeAngle.rounded() }
    }
    let preset = DuoPosture.allCases.first { $0.hingeAngle == currentHingeAngle }
    return preset?.isFolded == (posture == "Folded") ? preset : nil
  }

  private func postureMenu(serial: String, current: EmulatorPosture) -> some View {
    Menu {
      ForEach([EmulatorPosture.closed, .halfOpened, .opened], id: \.self) { posture in
        Toggle(
          posture.label,
          isOn: Binding(
            get: { posture == current },
            set: { _ in
              Task {
                postureFailed = !(await posture.apply(serial: serial))
                emulatorPosture = await EmulatorPosture.current(serial: serial)
              }
            }))
      }
    } label: {
      Image(systemName: postureFailed ? "exclamationmark.triangle" : "rectangle.split.2x1")
    }
    .menuStyle(.button)
    .menuIndicator(.hidden)
    .buttonStyle(DeviceControlButtonStyle())
    .fixedSize()
    .help(postureFailed ? "The last posture change did not reach the emulator." : "Posture: moves the emulator's hinge.")
    .accessibilityLabel(postureFailed ? "Posture failed, retry" : "Posture")
  }

  /// The panel an iPhone Duo's posture lit: the only lit one, else the first.
  private var mainScreenID: UInt32? {
    let litIDs = screenIDs.filter { lit[$0] == true }
    return litIDs.count == 1 ? litIDs[0] : screenIDs.first
  }

  /// Folded when the smaller panel, the cover, is the only lit one.
  private var posture: String? {
    guard screenIDs.count > 1, screenIDs.filter({ lit[$0] == true }).count == 1, let main = mainScreenID,
      let area = pixelArea(main), let smallest = screenIDs.compactMap(pixelArea).min()
    else { return nil }
    return area == smallest ? "Folded" : "Unfolded"
  }

  private func pixelArea(_ screenID: UInt32) -> CGFloat? {
    pixelSizes[screenID].map { $0.width * $0.height }
  }

  private var displayedScreenIDs: [UInt32] {
    if framed, device.formFactor == .dual, let mainScreenID { return [mainScreenID] }
    let litIDs = screenIDs.filter { lit[$0] == true }
    return litIDs.count == 1 ? litIDs : screenIDs
  }

  private func screenHeight(_ screenID: UInt32) -> CGFloat {
    if let size = accurateSize(screenID) { return size.height }
    let full = fittedHeight - screenPadding * 2
    return displayedScreenIDs.count > 1 && screenID != mainScreenID ? full * 0.3 : full
  }

  private func layoutSize(_ screenID: UInt32) -> CGSize? {
    framed ? frameSize(screenID) ?? pixelSizes[screenID] : pixelSizes[screenID]
  }

  private func screenWidth(_ screenID: UInt32) -> CGFloat? {
    if let size = accurateSize(screenID) { return size.width }
    guard let size = layoutSize(screenID), size.height > 0 else { return nil }
    return screenHeight(screenID) * size.width / size.height
  }

  private var replayWidth: CGFloat? {
    guard let size = replaySize, size.height > 0 else { return nil }
    return (fittedHeight - screenPadding * 2) * size.width / size.height
  }

  private var width: CGFloat {
    let widths = displayedScreenIDs.compactMap(screenWidth)
    if widths.count == displayedScreenIDs.count {
      return max(Self.minimumWidth, widths.reduce(0, +) + screenPadding * CGFloat(displayedScreenIDs.count + 1))
    }
    if case .remote = device { return max(360, fittedHeight * 0.6) }
    switch device.formFactor {
    case .phone: return max(Self.minimumWidth, fittedHeight * 0.52)
    case .tablet: return fittedHeight * 0.78
    case .dual: return fittedHeight * 1.4
    case .desktop: return fittedHeight * 1.6
    }
  }

  private var fittedHeight: CGFloat {
    if let height = displayedScreenIDs.compactMap({ accurateSize($0)?.height }).max() {
      return height + screenPadding * 2
    }
    let availableHeight =
      screenHeight
      - (viewer && (interactive && Self.hasButtons(owned) || frameOption != nil || offersStreamQuality)
        ? controlsHeight + Space.lg : 0)
    let screenHeight = min(availableHeight, maxCardHeight.map { max(0, $0 - headerHeight - 1) } ?? availableHeight)
    if device.desktopBuild != nil, let size = pixelSizes[1], size.width > 0, size.height > 0 {
      let padding = screenPadding * 2
      return nativeFittedSize(
        pointSize: size, maxWidth: max(0, (maxWidth ?? .greatestFiniteMagnitude) - padding),
        maxHeight: max(0, screenHeight - padding)
      ).height + padding
    }
    guard let maxWidth else { return screenHeight }
    if replaying, let size = replaySize, size.width > 0, size.height > 0 {
      return min(screenHeight, (maxWidth - screenPadding * 2) * size.height / size.width + screenPadding * 2)
    }
    let ratios = displayedScreenIDs.compactMap { screenID -> CGFloat? in
      guard let size = layoutSize(screenID), size.height > 0 else { return nil }
      return size.width / size.height * (displayedScreenIDs.count > 1 && screenID != mainScreenID ? 0.3 : 1)
    }
    if ratios.count == displayedScreenIDs.count, !ratios.isEmpty {
      let room = maxWidth - screenPadding * CGFloat(displayedScreenIDs.count + 1)
      return min(screenHeight, room / ratios.reduce(0, +) + screenPadding * 2)
    }
    if case .remote = device { return min(screenHeight, maxWidth / 0.6) }
    switch device.formFactor {
    case .phone: return min(screenHeight, maxWidth / 0.52)
    case .tablet: return min(screenHeight, maxWidth / 0.78)
    case .dual: return min(screenHeight, maxWidth / 1.4)
    case .desktop: return min(screenHeight, maxWidth / 1.6)
    }
  }

  private var source: String {
    switch device {
    case .ios(_, let d): return d.physical ? "iOS device" : "iOS Simulator"
    case .android(_, let d): return device.isApkSim ? "APKSim" : d.physical ? "Android device" : "Android Emulator"
    case .remote(let d): return remoteDeviceDisplayName(d.backend)
    case .web(let d): return d.headless ? "Chrome, headless" : "Chrome"
    case .macos: return "macOS app"
    case .windows: return "Windows app"
    case .linux: return "Linux app"
    }
  }

  private func accurateSize(_ screenID: UInt32) -> CGSize? {
    guard viewer, !replaying, let pixelScale, let size = layoutSize(screenID) else { return nil }
    let scale = pixelScale * (framed ? framePixelsPerUnit : 1)
    return CGSize(width: size.width * scale, height: size.height * scale)
  }

  private func accurateScreenSize(_ screenID: UInt32) -> CGSize? {
    guard let pixelScale, let size = pixelSizes[screenID] else { return nil }
    return CGSize(width: size.width * pixelScale, height: size.height * pixelScale)
  }

  private var identity: String {
    var parts = [[device.label, device.detail].compactMap { $0 }.joined(separator: " "), source]
    if let tool = ActivityBadge(device.activity)?.driverTool { parts.append("Driven by \(tool)") }
    return parts.joined(separator: ", ")
  }

  @ViewBuilder private var screen: some View {
    switch device {
    case _ where device.hostedMachine != nil || device.platform == "windows" || device.platform == "linux":
      if let hostedPreview {
        switch hostedPreview {
        case .message(let text, let remedy): PhysicalMessage(text: text, remedy: remedy)
        case .stream: placeholder("Connecting to the hosted device")
        }
      } else if let workspace {
        PhysicalDeviceScreen(
          device: device, owner: owner, workspace: workspace, interactive: interactive, covered: buildCovered,
          onPixelSizeChange: { pixelSizes[1] = pointSize($0) }, onControlLost: onControlLost, windowChoice: choice,
          quality: device.platform == "windows" || device.platform == "linux" ? .standard : streamQuality,
          clipboard: serverClipboard
        )
        .id([device.id, owned.activityKey].compactMap { $0 }.joined(separator: "|"))
        .frame(width: screenWidth(1))
        .padding(screenPadding)
        .onReceive(choice.$currentPointSize) { size in
          if device.desktopBuild != nil, let size { pixelSizes[1] = size }
        }
      } else {
        placeholder("A workspace is required to view this hosted device.")
      }
    case _ where !owner.isLocal || device.isApkSim:
      if let workspace, device.platform == "ios" || device.platform == "android" {
        PhysicalDeviceScreen(
          device: device, owner: owner, workspace: workspace, interactive: interactive, covered: buildCovered,
          onPixelSizeChange: { pixelSizes[1] = $0 }, onControlLost: onControlLost, quality: streamQuality,
          clipboard: serverClipboard
        )
        .id(owned.streamID)
        .frame(width: screenWidth(1))
        .padding(screenPadding)
      } else {
        placeholder("Stim Desktop shows this device only on the Mac that runs it.")
      }
    case .macos(let app) where device.hostedMachine == nil:
      MacosLocalScreen(app: app, choice: choice, viewer: viewer) { pixelSizes[1] = $0 }
        .frame(width: screenWidth(1))
        .padding(screenPadding)
    case .ios(_, let sim) where device.isRunning && owned.localSimulatorUDID != nil:
      HStack(alignment: .bottom, spacing: displayedScreenIDs.count > 1 ? screenPadding : 0) {
        ForEach(screenIDs, id: \.self) { screenID in
          SimulatorDisplayView(
            udid: sim.udid, screenID: screenID, interactive: interactive && displayedScreenIDs.contains(screenID),
            onPixelSizeChange: { pixelSizes[screenID] = $0 },
            onLitChange: screenIDs.count > 1 ? { lit[screenID] = $0 } : nil,
            buttons: screenID == mainScreenID ? simulatorButtons : nil,
            hingeAngle: viewer && device.formFactor == .dual && posture == "Unfolded" && screenID == mainScreenID
              ? observedHingeAngle : nil,
            showsDeviceFrame: viewer && showsDeviceFrame, onFrameSizeChange: viewer ? { frameSizes[screenID] = $0 } : nil,
            duoFrame: viewer && device.formFactor == .dual ? duoFrame : nil, activeScreenID: mainScreenID,
            duoHingeAngle: observedHingeAngle, artworkScale: pixelScale.map { $0 * framePixelsPerUnit },
            accurateScreenSize: accurateScreenSize(screenID), onInput: onInput,
            hardwareKeyboard: sim.owned
          )
          .frame(
            width: displayedScreenIDs.contains(screenID) ? screenWidth(screenID) : 0,
            height: displayedScreenIDs.contains(screenID) ? screenHeight(screenID) : 0
          )
          .opacity(displayedScreenIDs.contains(screenID) ? 1 : 0)
          .accessibilityHidden(!displayedScreenIDs.contains(screenID))
        }
      }
      .padding(screenPadding)
      .task(id: sim.udid) {
        while !Task.isCancelled {
          let ids = CoreSimulator.screenIDs(udid: sim.udid)
          if !ids.isEmpty { screenIDs = device.formFactor == .dual ? ids : [ids[0]] }
          if !ids.isEmpty, device.formFactor != .dual || ids.count > 1 { return }
          try? await Task.sleep(for: .seconds(2))
        }
      }
    case .android(_, let avd) where device.isRunning && avd.owned && !avd.physical && avd.host == nil:
      if let serial = owned.localEmulatorSerial {
        EmulatorScreen(
          serial: serial, interactive: interactive, buttons: emulatorButtons, avdName: avd.name,
          fullResolution: pixelScale != nil,
          artworkScale: pixelScale,
          accurateScreenSize: accurateScreenSize(1),
          showsDeviceFrame: viewer && showsDeviceFrame, onFrameSizeChange: viewer ? { frameSizes[1] = $0 } : nil
        ) { pixelSizes[1] = $0 }
        .frame(width: screenWidth(1))
        .padding(screenPadding)
        .task(id: "\(serial) \(String(describing: pixelSizes[1]))") {
          while !Task.isCancelled {
            emulatorPosture = await EmulatorPosture.current(serial: serial)
            try? await Task.sleep(for: .seconds(emulatorPosture == nil ? 30 : 5))
          }
        }
      } else {
        placeholder(device.state)
      }
    case .web(let browser) where browser.running:
      if let endpoint = browser.cdpEndpoint.flatMap(URL.init(string:)), let pid = browser.pid, let target = browser.targetId {
        WebScreen(endpoint: endpoint, chromePid: Int32(pid), targetId: target, interactive: interactive) {
          pixelSizes[1] = $0
        }
        .frame(width: screenWidth(1))
        .padding(screenPadding)
      } else {
        placeholder("Chrome runs, but stim status reports no page to show yet.")
      }
    case .remote(let remote):
      if let url = remote.webPreviewUrl.flatMap(URL.init(string:)), ["http", "https"].contains(url.scheme) {
        RemotePreview(url: url).padding(screenPadding)
      } else {
        placeholder("No preview URL was recorded for session \(remote.sessionId).")
      }
    default:
      if isPhysical, let workspace {
        PhysicalDeviceScreen(
          device: device, owner: owner, workspace: workspace, interactive: interactive,
          onPixelSizeChange: { pixelSizes[1] = $0 },
          onControlLost: onControlLost, quality: streamQuality, clipboard: serverClipboard
        )
        .id(device.id)
        .frame(width: screenWidth(1))
        .padding(screenPadding)
      } else {
        placeholder(device.state)
      }
    }
  }

  private var choice: MacosWindowChoice { windowChoice ?? ownWindowChoice }

  /// A macOS window is sized in points, so its tile fits it at native size; other screens only use the aspect.
  private func pointSize(_ pixels: CGSize) -> CGSize {
    guard device.desktopBuild != nil else { return pixels }
    return choice.currentPointSize ?? CGSize(width: pixels.width / displayScale, height: pixels.height / displayScale)
  }

  private func placeholder(_ text: String) -> some View {
    ScreenMessage(text: text)
  }
}

private struct DeviceControlButtonStyle: ButtonStyle {
  var active = false
  @Environment(\.isEnabled) private var isEnabled

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .iconFont(IconSize.medium, weight: .regular)
      .foregroundStyle(Palette.text)
      .frame(width: 32, height: 32)
      .background(Palette.text.opacity(active ? Opacity.pressed : 0), in: Capsule())
      .hoverHighlight(radius: Radius.round)
      .opacity(isEnabled ? (configuration.isPressed ? 0.7 : 1) : Opacity.disabled)
  }
}

private struct RemotePreview: NSViewRepresentable {
  var url: URL

  /// Hides the page's own scrollbars and gives it a background matching the
  /// tile, so macOS's legacy always-visible scrollbar track (shown with a
  /// mouse connected, or "Show scroll bars: Always") never shows through as
  /// a white bar next to the dark preview.
  static let hideScrollbarsScript = """
    (function () {
      var style = document.createElement('style');
      style.textContent = [
        '::-webkit-scrollbar { display: none; }',
        'html, body { overflow: hidden; scrollbar-width: none; background: #0c0a11; }',
      ].join('\\n');
      document.head.appendChild(style);
    })();
    """

  final class Coordinator: NSObject, WKNavigationDelegate {
    var loaded: URL?

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
      webView.evaluateJavaScript("document.documentElement.scrollHeight") { result, _ in
        guard let pageHeight = result as? CGFloat, pageHeight > webView.bounds.height else { return }
        webView.pageZoom = webView.bounds.height / pageHeight
      }
    }
  }

  func makeCoordinator() -> Coordinator { Coordinator() }

  func makeNSView(context: Context) -> WKWebView {
    let userContentController = WKUserContentController()
    userContentController.addUserScript(
      WKUserScript(
        source: Self.hideScrollbarsScript, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
    let configuration = WKWebViewConfiguration()
    configuration.userContentController = userContentController

    let view = WKWebView(frame: .zero, configuration: configuration)
    view.navigationDelegate = context.coordinator
    view.setValue(false, forKey: "drawsBackground")
    view.underPageBackgroundColor = NSColor(Media.screen)
    return view
  }

  func updateNSView(_ view: WKWebView, context: Context) {
    guard context.coordinator.loaded != url else { return }
    context.coordinator.loaded = url
    view.load(URLRequest(url: url))
  }
}

private struct EmulatorScreen: View {
  var serial: String
  var interactive: Bool
  var buttons: EmulatorButtons
  var avdName: String
  var fullResolution: Bool
  var artworkScale: CGFloat?
  var accurateScreenSize: CGSize?
  var showsDeviceFrame: Bool
  var onFrameSizeChange: ((CGSize?) -> Void)?
  var onPixelSizeChange: (CGSize) -> Void
  @State private var status = EmulatorStreamStatus.connecting

  var body: some View {
    EmulatorDisplayView(
      serial: serial, interactive: interactive,
      onStatus: { status in DispatchQueue.main.async { self.status = status } },
      onPixelSizeChange: { size in DispatchQueue.main.async { onPixelSizeChange(size) } }, buttons: buttons,
      avdName: avdName, showsDeviceFrame: showsDeviceFrame, onFrameSizeChange: onFrameSizeChange, fullResolution: fullResolution,
      artworkScale: artworkScale, accurateScreenSize: accurateScreenSize
    )
    .overlay {
      switch status {
      case .connecting: ScreenMessage(text: "Connecting to the emulator")
      case .noEndpoint: ScreenMessage(text: "This emulator has no gRPC endpoint. Frames appear after Stim next boots it.")
      case .streaming: EmptyView()
      }
    }
  }
}

private struct WebScreen: View {
  var endpoint: URL
  var chromePid: Int32
  var targetId: String
  var interactive: Bool
  var onPixelSizeChange: (CGSize) -> Void
  @State private var status = WebStreamStatus.connecting

  var body: some View {
    WebDisplayView(
      endpoint: endpoint, chromePid: chromePid, targetId: targetId, interactive: interactive,
      onStatus: { status in DispatchQueue.main.async { self.status = status } },
      onPixelSizeChange: { size in DispatchQueue.main.async { onPixelSizeChange(size) } }
    )
    .overlay {
      switch status {
      case .connecting: ScreenMessage(text: "Connecting to Chrome")
      case .refused(let reason): ScreenMessage(text: reason)
      case .streaming: EmptyView()
      }
    }
  }
}

/// Covers a device's screen while its build runs; the workspace header shows the phase, progress and elapsed time.
private struct BuildCover: View {
  var build: Build
  var opaque: Bool
  var heading: String? = nil
  @Environment(\.workspaceTitle) private var title

  private var message: String {
    if let heading { return heading }
    switch build.waitingFor?.kind {
    case "device-slot": return "Waiting for an \(platformName(build.platform)) device slot"
    case "build-slot": return "Waiting for a build slot"
    default: break
    }
    if build.phase == "wait", let waitingOn = build.waitingOn {
      return "Waiting for \(title(waitingOn.path))'s \(platformName(build.platform)) build"
    }
    return "Waiting for the \(platformName(build.platform)) build"
  }

  var body: some View {
    VStack(spacing: Space.sm) {
      StimBuildAnimation(platform: build.platform)
        .environment(\.colorScheme, .dark)
        .frame(width: 56, height: 84)
      Text(message)
        .font(.stim(.callout)).foregroundStyle(.white.opacity(0.85))
    }
    .multilineTextAlignment(.center)
    .padding()
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(Media.screen.opacity(opaque ? 1 : 0.85))
    .allowsHitTesting(false)
  }
}

struct ScreenMessage: View {
  var text: String

  var body: some View {
    Text(text)
      .font(.stim(.callout))
      .foregroundStyle(Palette.tertiary)
      .multilineTextAlignment(.center)
      .padding()
      .frame(maxWidth: .infinity, maxHeight: .infinity)
  }
}

extension ActivityBadge {
  fileprivate var driverTool: String? {
    if case .driven(let tool, _) = self { return tool }
    return nil
  }
}

private struct ClipboardSyncID: Hashable {
  var target: String
  var flush: Bool
}

private struct ClipboardRequest: Equatable {
  var target: String
  var text: String
}
