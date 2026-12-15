import Foundation

/// One service the workspace's `services` setting declares or `stim services start` recorded, from `stim status`.
public struct WorkspaceService: Decodable, Identifiable, Hashable, Sendable {
  public var name: String
  public var running: Bool
  /// The allocated ports by label; empty until the service first starts.
  public var ports: [String: Int]
  /// `idle` or `command` for a stopped service Stim stopped; nil otherwise.
  public var stoppedBy: String?
  public var dependsOn: [String]?
  /// True on a recorded service the settings no longer declare; nil from an older `stim`.
  public var undeclared: Bool?
  public var teardownFailure: String?

  public var id: String { name }

  /// Whether Start applies: only a declared service starts, while any running one stops.
  public var startable: Bool { undeclared != true }

  /// The allocated ports, ordered by label.
  public var sortedPorts: [(label: String, port: Int)] {
    ports.sorted { $0.key < $1.key }.map { (label: $0.key, port: $0.value) }
  }

  /// What the row says the service is doing: `transition` is the request this client is running for it.
  public func statusLabel(transition: ServiceTransition?) -> String {
    switch transition {
    case .starting: return "Starting\u{2026}"
    case .stopping: return "Stopping\u{2026}"
    case nil: return running ? "Running" : stoppedBy == "idle" ? "Stopped while idle" : "Stopped"
    }
  }

  public func tone(transition: ServiceTransition?) -> Tone {
    if transition != nil { return .brand }
    if teardownFailure != nil { return .warning }
    return running ? .success : .tertiary
  }
}

/// A start or stop this client has asked for and whose result has not reached the status payload yet.
public enum ServiceTransition: Hashable, Sendable {
  case starting
  case stopping
}

/// The `action` names that start and stop workspace services.
public enum ServicesAction: String, Sendable {
  case start = "services-start"
  case stop = "services-stop"

  public var transition: ServiceTransition { self == .start ? .starting : .stopping }
}

/// The services a Start All or Stop All changes: the stopped ones that can start, or the running ones.
public func servicesChanged(by action: ServicesAction, in services: [WorkspaceService]) -> [String] {
  services.filter { action == .start ? !$0.running && $0.startable : $0.running }.map(\.name)
}

/// The bulk actions the Services header offers: Start All while one can start, Stop All while one runs.
public func servicesBulkActions(_ services: [WorkspaceService]) -> [ServicesAction] {
  [ServicesAction.start, .stop].filter { !servicesChanged(by: $0, in: services).isEmpty }
}

/// The services the detail canvas shows for `workspace` and whether it offers Start and Stop. The actions go to this
/// Mac's own server, so a workspace a paired machine reports shows none: at the same path they would act on this Mac's
/// checkout (LLP 0012).
public func detailServices(
  _ workspace: Workspace, owner: ServerOwner, localServer: ServerClient.State?
) -> (services: [WorkspaceService], controls: Bool) {
  guard owner.isLocal, let services = workspace.services, !services.isEmpty else { return ([], false) }
  return (services, servicesActionsOffered(localServer))
}

/// Whether the connected stim-server runs the services actions for this client.
public func servicesActionsOffered(_ state: ServerClient.State?) -> Bool {
  guard case .open(let hello)? = state, hello.capabilities.contains("control"), let actions = hello.actions else {
    return false
  }
  return actions.contains(ServicesAction.start.rawValue) && actions.contains(ServicesAction.stop.rawValue)
}

/// Starts or stops the workspace's services, or only `service`, through the same-home stim-server. Resolves when the
/// server reports every transition done; a failed service throws the server's message, which names it.
@MainActor public func runServerServicesAction(
  _ action: ServicesAction, service: String?, workspace: String, stimHome: String,
  connection: (client: ServerClient, home: String)?
) async throws {
  let client = try desktopActionServer(connection, stimHome: stimHome, action: "start or stop services")
  guard servicesActionsOffered(client.state) else {
    throw ServerError(code: "unsupported", message: "Update stim-server to start and stop services from Stim Desktop.")
  }
  var params: [String: JSONValue] = ["action": .string(action.rawValue), "workspace": .string(workspace)]
  if let service { params["service"] = .string(service) }
  _ = try await client.request("action", params)
}
