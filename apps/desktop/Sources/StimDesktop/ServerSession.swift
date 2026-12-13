import Combine
import Foundation
import StimKit

/// A connection to the stim-server that owns what a view shows. `shared` is Stim Desktop's own connection to the Stim
/// home's stimd, which `ServerController` found or started, over the socket `run/stimd.json` names, where stimd gives
/// this user every local capability without pairing. A paired server's session connects over the pairing's Noise
/// transport and offers none of the connections that name this Mac's Stim home.
@MainActor final class ServerSession: ObservableObject {
  static let shared = ServerSession(controller: .shared)

  /// The session of the server that owns a workspace or device; nil for a pairing with no session.
  static func session(for owner: ServerOwner) -> ServerSession? {
    switch owner {
    case .local: return shared
    case .paired(let id): return PairedServerSessions.shared.sessions[id]
    }
  }

  static func link(for owner: ServerOwner) -> ServerLink {
    session(for: owner)?.link ?? .connecting
  }

  static func screen(for device: OwnedDevice, now: Date) -> PhysicalScreen {
    let name = session(for: device.owner)?.name ?? ""
    return device.screen(link: link(for: device.owner), now: now, server: name.isEmpty ? "the paired machine" : name)
  }

  /// The name the server shows for this connection: the release app, as `scripts/release.sh` bundles it, or Stim Dev.
  static let clientName = Bundle.main.bundleIdentifier == "dev.stim.desktop" ? "Stim Desktop" : "Stim Dev"

  /// The open connection.
  @Published private(set) var client: ServerClient?
  @Published private(set) var state = ServerClient.State.idle
  let owner: ServerOwner

  private let controller: ServerController?
  @Published private(set) var name: String
  @Published private(set) var offlineSince: Date?
  private var connection: ServerClient?
  private var watch: AnyCancellable?
  private var key: String?

  init(controller: ServerController) {
    owner = .local
    name = "stim-server"
    self.controller = controller
    watch = controller.$state.sink { [weak self] _ in
      DispatchQueue.main.async { MainActor.assumeIsolated { self?.follow(controller.state) } }
    }
    controller.reconnect = { [weak self] in
      guard let self else { return }
      key = nil
      follow(controller.state)
    }
  }

  init(pairing: PairedServer, client: ServerClient, offlineSince: Date? = nil) {
    owner = .paired(pairing.id)
    self.offlineSince = offlineSince
    name = pairing.name
    controller = nil
    connection = client
    self.client = client
    state = client.state
  }

  fileprivate func follow(pairing: PairedServer, client: ServerClient) {
    guard controller == nil, client === connection else { return }
    if name != pairing.name { name = pairing.name }
    if state != client.state {
      if case .open = state { offlineSince = Date() } else if case .open = client.state { offlineSince = nil }
      state = client.state
    }
  }

  var isOpen: Bool { client?.isOpen == true }

  var pairedAccess: PairedAccess? {
    guard case .paired = owner else { return nil }
    var deviceID: String?
    if case .open(let hello) = state { deviceID = hello.device?.id }
    return PairedAccess(state: state, server: name.isEmpty ? "the paired machine" : name, deviceID: deviceID)
  }

  func runPairedAction(_ action: String, workspace: String) async throws {
    guard case .paired(let id) = owner, let client, pairedAccess?.actions.contains(action) == true else {
      throw ServerError(code: "forbidden", message: pairedAccess?.reason ?? "This server does not offer \(action).")
    }
    do {
      _ = try await client.request("action", ["action": .string(action), "workspace": .string(workspace)])
    } catch let error as ServerError where error.code == "forbidden" {
      PairedServers.shared.reconnect(id: id)
      throw error
    }
  }

  var statsConnection: (client: ServerClient, home: String)? {
    guard let client, let feed = feedConnection, feed.client === client else { return nil }
    return feed
  }

  /// The connection for the status feed.
  var feedConnection: (client: ServerClient, home: String)? {
    guard let controller, let connection, case .running = controller.state, let record = controller.record,
      key == Self.key(record)
    else { return nil }
    return (connection, controller.stimHome)
  }

  private static func key(_ record: StimdRecord) -> String { "\(record.pid) \(record.socket) \(record.build)" }

  var link: ServerLink {
    guard let controller else {
      switch state {
      case .idle, .connecting: return .connecting
      case .open(let hello):
        return .open(
          desktopApi: hello.desktopApi, capabilities: hello.capabilities, hostCapabilities: hello.host?.capabilities ?? [])
      case .waiting(_, let reason): return .unavailable("Can't reach \(name): \(reason) Retrying.")
      case .refused(let error): return .unavailable(error.message)
      }
    }
    guard client != nil else {
      switch controller.state {
      case .starting, .off, .running: return .connecting
      case .notReady(.pending, _): return .connecting
      case .notReady(.degraded(let reason), _): return .unavailable("Degraded: \(abbreviatingHome(reason))")
      case .failed(let message): return .unavailable(message)
      }
    }
    switch state {
    case .idle, .connecting: return .connecting
    case .open(let hello):
      return .open(
        desktopApi: hello.desktopApi, capabilities: hello.capabilities, hostCapabilities: hello.host?.capabilities ?? [])
    case .waiting(_, let reason): return .unavailable("stimd is unreachable: \(reason) Retrying.")
    case .refused(let error): return .unavailable(error.message)
    }
  }

  private func follow(_ state: ServerController.State) {
    guard let controller else { return }
    guard case .running = state, let record = controller.record else {
      replace(key: nil, record: nil)
      return
    }
    let key = Self.key(record)
    if key != self.key || (client == nil && connection?.isOpen != true) {
      replace(key: key, record: record)
    }
  }

  private func replace(key: String?, record: StimdRecord?) {
    guard let controller else { return }
    connection?.stop()
    connection = nil
    client = nil
    let replacesServer = self.key != nil
    self.key = key
    self.state = .idle
    if record == nil || replacesServer { controller.connectionRefused(nil) }
    guard let record else { return }
    let home = controller.stimHome
    let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "dev"
    let client = ServerClient(
      endpoint: URL(fileURLWithPath: record.socket), clientName: Self.clientName, clientVersion: version,
      bootstrap: { DesktopBootstrapKey.read(stimHome: home) },
      transport: { [weak controller] socket, onEvent in
        let loopbackOnly = !UserDefaults.standard.bool(forKey: AppPreferences.Key.servesPhones)
        return UnixSocketTransport(
          path: socket.path, loopbackOnly: loopbackOnly, port: loopbackOnly && !StimHome.isDefault(home) ? 0 : nil,
          onListening: { controller?.netListening($0) }, onEvent: onEvent)
      })
    client.onState = { [weak self, weak client] state in
      guard let self, let client, client === self.connection else { return }
      self.state = state
      switch state {
      case .refused(let refusal): controller.connectionRefused(refusal.message)
      case .open: controller.connectionRefused(nil)
      case .idle, .connecting, .waiting: break
      }
    }
    connection = client
    self.client = client
    client.start()
  }
}

@MainActor final class PairedServerSessions: ObservableObject {
  static let shared = PairedServerSessions()

  @Published private(set) var sessions: [String: ServerSession] = [:]
  @Published private(set) var entries: [PairedServers.Entry] = []
  private var servers: PairedServers?
  private var offlineSince: [String: Date] = [:]
  private var knownLocalServerID: String?

  func start() {
    guard servers == nil else { return }
    let servers = PairedServers.shared
    self.servers = servers
    servers.onChange = { [weak self, weak servers] in
      guard let self, let servers, self.servers === servers else { return }
      self.sync(servers, localServerID: self.lastLocalServerID())
    }
    servers.start()
  }

  func localServerChanged() {
    guard let servers else { return }
    sync(servers, localServerID: lastLocalServerID())
  }

  private func lastLocalServerID() -> String? {
    if let id = Self.localServerID { knownLocalServerID = id }
    return knownLocalServerID
  }

  static var localServerID: String? {
    if case .open(let hello) = ServerSession.shared.state { return hello.server.id }
    return nil
  }

  func sync(_ servers: PairedServers, localServerID: String?) {
    var next: [String: ServerSession] = [:]
    var shown: [PairedServers.Entry] = []
    for entry in servers.entries {
      guard let pairing = entry.pairing else { continue }
      let client = servers.client(for: pairing.id)
      if let local = localServerID, pairing.serverID == local || client?.helloServerID == local { continue }
      shown.append(entry)
      if let previous = sessions[pairing.id] {
        offlineSince[pairing.id] = previous.isOpen ? Date() : previous.offlineSince
      }
      guard let client else { continue }
      if let session = sessions[pairing.id], session.client === client {
        session.follow(pairing: pairing, client: client)
        next[pairing.id] = session
      } else {
        next[pairing.id] = ServerSession(pairing: pairing, client: client, offlineSince: offlineSince[pairing.id])
      }
    }
    offlineSince = offlineSince.filter { id, _ in shown.contains { $0.id == id } }
    sessions = next
    entries = shown.sorted {
      ($0.pairing?.name.lowercased() ?? "", $0.id) < ($1.pairing?.name.lowercased() ?? "", $1.id)
    }
  }
}

extension ServerClient {
  fileprivate var helloServerID: String? {
    if case .open(let hello) = state { return hello.server.id }
    return nil
  }
}
