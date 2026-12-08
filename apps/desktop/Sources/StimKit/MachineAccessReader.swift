import Foundation

/// Reads and requests machine access through the matching local server.
@MainActor public struct MachineAccessReader {
  private let environment: Task<[String: String], Never>
  private let diagnostics: Diagnostics
  private let server: @MainActor () -> (client: ServerClient, home: String)?

  public init(
    environment: Task<[String: String], Never>, diagnostics: Diagnostics = .shared,
    server: @escaping @MainActor () -> (client: ServerClient, home: String)?
  ) {
    self.environment = environment
    self.diagnostics = diagnostics
    self.server = server
  }

  /// With `ask`, asks the remote machines for access. Otherwise reads doctor: with `fresh` the server reads again, and
  /// without it the server answers with a report under a minute old or joins a read under way.
  public func report(cwd: String, ask: Bool, ticket: String? = nil, fresh: Bool) async throws -> DoctorReport {
    let environment = await environment.value
    try Task.checkCancellation()
    if ask { return try await request(cwd: cwd, ticket: ticket, stimHome: StimHome.path(environment: environment)) }
    guard let client = readCapableServer(server(), stimHome: StimHome.path(environment: environment)) else {
      throw ServerError(
        code: "not-connected", message: "The local stim-server is not ready to check machine access for this Stim home.")
    }
    guard case .open(let hello) = client.state, hello.desktopApi == ServerProtocol.desktopApi else {
      throw ServerError(code: "unsupported", message: "Update the local stim-server to read setup reports.")
    }
    let target: [String: JSONValue] = ["report": .string("doctor"), "cwd": .string(cwd)]
    let result = try await fresh ? client.report(target) : client.read("desktop.reports.get", target)
    guard case .object(let snapshot) = result, snapshot["pending"] == .bool(false), let value = snapshot["value"] else {
      throw ServerError(code: "bad-response", message: "The local stim-server did not return a completed setup report.")
    }
    return try decodeReporting(DoctorReport.self, from: value, source: .server, diagnostics: diagnostics)
  }

  private func request(cwd: String, ticket: String?, stimHome: String) async throws -> DoctorReport {
    let client = try desktopActionServer(server(), stimHome: stimHome, action: "request machine access for this Stim home")
    guard case .open(let hello) = client.state, hello.desktopApi == ServerProtocol.desktopApi else {
      throw ServerError(code: "unsupported", message: "Update stim-server to request machine access from Desktop.")
    }
    var params: [String: JSONValue] = ["cwd": .string(cwd)]
    if let ticket { params["ticket"] = .string(ticket) }
    let (events, continuation) = AsyncThrowingStream<ServerEvent, Error>.makeStream()
    var terminal: ServerEvent?
    let unsubscribe = try client.subscribeAction(
      "desktop.machine-access.subscribe", params: params,
      onCancellationEvent: { event in
        if event.name == "desktop-machine-access-ended" { terminal = event }
      },
      onEvent: { event in
        if event.name == "desktop-machine-access-ended" { terminal = event }
        continuation.yield(event)
      })
    func result(_ event: ServerEvent) throws -> DoctorReport {
      guard let exit = event.fields["exitCode"]?.number, exit == 0 || exit == 1,
        let stdout = event.fields["stdout"]?.string, let message = event.fields["message"]?.string
      else { throw ServerError(code: "bad-response", message: "Invalid machine access result from stim-server.") }
      let data = Data(stdout.utf8)
      if exit == 1 {
        let failure = try? JSONDecoder().decode([String: JSONValue].self, from: data)
        throw ServerError(code: failure?["code"]?.string ?? "action-failed", message: failure?["message"]?.string ?? message)
      }
      return try decodeReporting(DoctorReport.self, from: data, source: .server, diagnostics: diagnostics)
    }
    defer { Task { try? await unsubscribe() } }
    do {
      return try await withTaskCancellationHandler {
        for try await event in events {
          try Task.checkCancellation()
          switch event.name {
          case "desktop-machine-access-ended": return try result(event)
          case "error":
            let failure: [String: JSONValue]
            if case .object(let fields)? = event.fields["error"] { failure = fields } else { failure = [:] }
            throw ServerError(
              code: failure["code"]?.string ?? "unknown",
              message: failure["message"]?.string ?? "Machine access request failed.")
          default: continue
          }
        }
        throw CancellationError()
      } onCancel: {
        continuation.finish(throwing: CancellationError())
      }
    } catch {
      try await unsubscribe()
      if error is CancellationError, let terminal, terminal.fields["exitCode"]?.number == 1 { return try result(terminal) }
      throw error
    }
  }
}
