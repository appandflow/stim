import Combine
import Foundation
import Observation
import StimKit
import StimStores

@MainActor
final class TipCoordinator: ObservableObject {
  @Published private(set) var topic: TipTopic?
  @Published private(set) var hasNext = false
  @Published private(set) var position = 0
  @Published private(set) var total = 0
  @Published private(set) var established = false
  var suppressed = true {
    didSet { if suppressed != oldValue { evaluate() } }
  }
  private let status: StatusStore
  private let machines: BuildMachinesModel
  private let persistence: TipStore
  private let discovery: DiscoveryStore
  private let tutorial: TutorialRecordStore
  private let defaults: UserDefaults
  private var subscriptions: Set<AnyCancellable> = []
  private var launchTimer: Timer?
  private var pollTimer: Timer?
  private var polling = false
  private var capabilities: [ProjectCapabilities] = []
  private var capabilityRoots: [String]?

  init(status: StatusStore, machines: BuildMachinesModel, defaults: UserDefaults = .standard) {
    self.status = status
    self.machines = machines
    self.defaults = defaults
    persistence = TipStore(defaults: defaults)
    discovery = DiscoveryStore(defaults: defaults)
    tutorial = TutorialRecordStore(defaults)
  }

  func start() {
    guard subscriptions.isEmpty else { return }
    status.$payload.compactMap { $0 }.sink { [weak self] payload in
      guard let self else { return }
      var usage = persistence.usage
      usage.observe(payload.environments, now: Date(), calendar: .current)
      if usage != persistence.usage { persistence.usage = usage }
      detectCapabilities()
      scheduleEvaluation()
    }.store(in: &subscriptions)
    NoticeCenter.shared.objectWillChange.sink { [weak self] _ in self?.scheduleEvaluation() }.store(in: &subscriptions)
    ServerController.shared.objectWillChange.sink { [weak self] _ in self?.scheduleEvaluation() }.store(in: &subscriptions)
    NotificationCenter.default.publisher(for: UserDefaults.didChangeNotification, object: defaults)
      .receive(on: DispatchQueue.main)
      .sink { [weak self] _ in self?.scheduleEvaluation() }.store(in: &subscriptions)
    trackMachines()
    launchTimer = Timer.scheduledTimer(withTimeInterval: 30, repeats: false) { [weak self] _ in
      MainActor.assumeIsolated { self?.poll() }
    }
    pollTimer = Timer.scheduledTimer(withTimeInterval: 600, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated { self?.poll() }
    }
    poll()
  }

  private func scheduleEvaluation() {
    Task { [weak self] in self?.evaluate() }
  }

  private func detectCapabilities() {
    let roots = status.projectList.map(\.project.root)
    guard roots != capabilityRoots else { return }
    capabilityRoots = roots
    Task {
      let detected = await Task.detached { roots.map { ProjectCapabilities.detect(root: $0) } }.value
      guard capabilityRoots == roots else { return }
      capabilities = detected
      evaluate()
    }
  }

  private func trackMachines() {
    withObservationTracking {
      _ = machines.entries
      _ = machines.peers
      _ = machines.settings.payload
      _ = machines.settings.error
    } onChange: { [weak self] in
      Task { @MainActor in
        self?.evaluate()
        self?.trackMachines()
      }
    }
  }

  private func poll() {
    guard !polling else { return }
    polling = true
    Task {
      await machines.refreshTailnet()
      await machines.settings.refresh()
      polling = false
      evaluate()
    }
  }

  private var inputs: TipInputs {
    var inputs = TipInputs()
    if machines.settings.error == nil {
      inputs.machines = machines.entries
      inputs.hosting = machines.settings.payload.map { $0.entry("remote.machines")?.value.strings ?? [] }
    }
    inputs.peers = machines.peers
    inputs.pairedPhones = ServerController.shared.pairedPhoneCount
    inputs.phoneApp = FeatureFlags.isEnabled(.phoneApp)
    inputs.tutorialCompleted = tutorial.completed
    inputs.tutorialOffered = AppPreferences.offersTutorial(defaults)
    inputs.sidebar = SidebarPreferences().options
    inputs.rows = status.sidebarList(inputs.sidebar).count
    inputs.workspaces = status.payload?.environments ?? []
    inputs.hasEASProject = capabilities.contains { $0.eas }
    inputs.hasMacosTarget = capabilities.contains { $0.macos }
    inputs.hasWindowsTarget = capabilities.contains { $0.windows }
    inputs.hasLinuxTarget = capabilities.contains { $0.linux }
    inputs.archived = status.payload?.archived ?? []
    inputs.serverRunning = ServerController.shared.isRunning
    return inputs
  }

  private func evaluate(direction: Tips.Direction? = nil) {
    let now = Date()
    let calendar = Calendar.current
    let inputs = inputs
    let ready = status.payload != nil && status.error == nil
    let established =
      ready && Tips.established(usage: persistence.usage, setupCompleted: discovery.setupCompleted)
    if self.established != established { self.established = established }
    let gate =
      ready
      && Tips.gate(
        usage: persistence.usage, setupCompleted: discovery.setupCompleted,
        workspaces: inputs.workspaces, enabled: persistence.enabled)
      && !suppressed && MainWindow.isShown
    var state = persistence.state
    var selected: TipTopic?
    var showsNext = false
    var available: [TipTopic] = []
    if Tips.visible(
      gate: gate, noticeCount: NoticeCenter.shared.notices.count, closedDay: state.closedDay, now: now,
      calendar: calendar)
    {
      if let direction {
        selected = Tips.move(
          direction: direction, inputs: inputs, state: &state, discoveries: discovery.states, now: now, calendar: calendar)
      } else {
        selected = Tips.select(inputs: inputs, state: &state, discoveries: discovery.states, now: now, calendar: calendar)
      }
      persistence.state = state
      available = Tips.available(inputs: inputs, state: state, discoveries: discovery.states, now: now, calendar: calendar)
      showsNext = available.count > 1
    }
    let position = selected.flatMap { available.firstIndex(of: $0) }.map { $0 + 1 } ?? 0
    if self.position != position { self.position = position }
    if total != available.count { total = available.count }
    if topic != selected { topic = selected }
    if hasNext != showsNext { hasNext = showsNext }
  }

  func next() { evaluate(direction: .forward) }

  func previous() { evaluate(direction: .backward) }

  func close() {
    persistence.close(now: Date(), calendar: .current)
    evaluate()
  }

  func perform() {
    guard let topic else { return }
    switch topic {
    case .buildMachine, .hostedSimulators:
      OpenRequests.shared.addMachine = AddMachineRequest(
        machineID: Tips.preselected(machines.peers, hostedSimulators: topic == .hostedSimulators)?.id,
        hostedSimulators: topic == .hostedSimulators)
    case .phone: OpenRequests.shared.pairsPhone = true
    case .tutorial: OpenRequests.shared.showTutorial()
    case .replay:
      if let archive = Tips.replayArchive(inputs) {
        OpenRequests.shared.workspaceLink = .workspace(WorkspaceOpenRequest(path: archive.projectRoot, archive: archive.id))
      }
    case .hideWorkspaces, .statusFilter, .easProfile, .macos, .windows, .linux, .logs: break
    }
  }
}
