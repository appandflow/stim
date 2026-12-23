import Darwin
import Foundation
import Network

/// What a transport reports: a text or binary message, that the socket closed, or that the server refused this client
/// until it pairs again or updates.
public enum ServerTransportEvent: Sendable {
  case text(String)
  case data(Data)
  case closed(String)
  case refused(ServerError)
}

/// A WebSocket to stim-server. Messages sent before the socket opens wait for it.
@MainActor public protocol ServerTransport: AnyObject {
  func send(_ text: String)
  func close()
}

public typealias ServerTransportFactory =
  @MainActor (URL, @escaping @MainActor (ServerTransportEvent) -> Void) -> ServerTransport

/// Runs `work` after a delay and returns a function that cancels it.
public typealias ServerScheduler = @MainActor (TimeInterval, @escaping @MainActor () -> Void) -> () -> Void

/// The requests `ReplayController` makes, so tests can answer them.
@MainActor public protocol ReplayServer: AnyObject {
  func request(_ method: String, _ params: [String: JSONValue]) async throws -> JSONValue
  func subscribe(
    _ method: String, params: @escaping @MainActor () -> [String: JSONValue],
    onSubscribed: @escaping @MainActor ([String: JSONValue]) -> Void,
    onEvent: @escaping @MainActor (ServerEvent) -> Void,
    onVideo: @escaping @MainActor (VideoPacket) -> Void
  ) -> () -> Void
}

/// A `ReplayServer` that also reports the control sessions the server ends.
@MainActor public protocol DeviceServer: ReplayServer {
  /// Runs `onEnded` for each `control-ended` event, and with a nil session when the connection drops.
  func observeControlEnded(_ onEnded: @escaping @MainActor (ControlEnded) -> Void) -> () -> Void
}

/// One connection to stim-server, as `apps/mobile/src/lib/connection.ts` keeps one: it reconnects with a delay that
/// doubles from 1 to 30 seconds, sends each subscription again after every `hello`, and stops on a refusal
/// (`ServerProtocol.refusalCodes`) until `start` runs again. A message it cannot parse closes the connection.
@MainActor public final class ServerClient: DeviceServer {
  public enum State: Equatable, Sendable {
    case idle
    case connecting
    case open(HelloResult)
    case waiting(retryIn: TimeInterval, reason: String)
    case refused(ServerError)
  }

  nonisolated static let minimumRetry: TimeInterval = 1
  nonisolated static let maximumRetry: TimeInterval = 30

  private final class Subscription {
    let method: String
    let params: @MainActor () -> [String: JSONValue]
    let onSubscribed: @MainActor ([String: JSONValue]) -> Void
    let onEvent: @MainActor (ServerEvent) -> Void
    let onVideo: @MainActor (VideoPacket) -> Void
    var serverID: String?
    var reconnects = true
    var finishAcceptance: (() -> Void)?
    var retry: TimeInterval = ServerClient.minimumRetry
    var cancelRetry: (() -> Void)?

    init(
      method: String, params: @escaping @MainActor () -> [String: JSONValue],
      onSubscribed: @escaping @MainActor ([String: JSONValue]) -> Void,
      onEvent: @escaping @MainActor (ServerEvent) -> Void, onVideo: @escaping @MainActor (VideoPacket) -> Void
    ) {
      self.method = method
      self.params = params
      self.onSubscribed = onSubscribed
      self.onEvent = onEvent
      self.onVideo = onVideo
    }
  }

  public let endpoint: URL
  public private(set) var state = State.idle {
    didSet { if state != oldValue { onState?(state) } }
  }
  public var onState: (@MainActor (State) -> Void)?
  public private(set) var hasDesktopAuthority = false

  private let clientName: String
  private let clientVersion: String
  private let bootstrap: @MainActor () -> DesktopBootstrapKey?
  private let makeTransport: ServerTransportFactory
  private let schedule: ServerScheduler
  private var transport: ServerTransport?
  private var nextID = 1
  private var pending: [Int: (continuation: CheckedContinuation<JSONValue, Error>, subscription: Subscription?)] = [:]
  private var subscriptions: [ObjectIdentifier: Subscription] = [:]
  private var actionReplies: [Int: Subscription] = [:]
  private var controlObservers: [UUID: @MainActor (ControlEnded) -> Void] = [:]
  private var retry = ServerClient.minimumRetry
  private var cancelReconnect: (() -> Void)?
  private var stopped = true
  private var reportReads: [String: ReportRead] = [:]
  private var nextReportWaiter = 0
  var busyRetryDelays: [Duration] = [.milliseconds(250), .milliseconds(500), .seconds(1), .seconds(2), .seconds(4)]
  /// Changes whenever the active transport is replaced or dropped, including reconnects to the same server.
  public private(set) var generation = 0

  /// `endpoint` is the file URL of the socket this Stim home's stimd names in `run/stimd.json`, or a paired server's
  /// `ws://` or `wss://` URL, whose `transport` runs the Noise handshake. A remote endpoint never runs the bootstrap
  /// and never sends `ServerProtocol.isLocalOnly` methods.
  public init(
    endpoint: URL, clientName: String, clientVersion: String,
    bootstrap: @escaping @MainActor () -> DesktopBootstrapKey? = { nil },
    transport: @escaping ServerTransportFactory = UnixSocketTransport.make,
    scheduler: @escaping ServerScheduler = ServerClient.dispatchAfter
  ) {
    self.endpoint = endpoint
    self.clientName = clientName
    self.clientVersion = clientVersion
    self.bootstrap = bootstrap
    self.makeTransport = transport
    self.schedule = scheduler
  }

  public static func dispatchAfter(_ delay: TimeInterval, _ work: @escaping @MainActor () -> Void) -> () -> Void {
    let task = Task { @MainActor in
      try? await Task.sleep(for: .seconds(delay))
      if !Task.isCancelled { work() }
    }
    return { task.cancel() }
  }

  public var isOpen: Bool {
    if case .open = state { return true }
    return false
  }

  /// Whether the endpoint is another machine's server rather than this Stim home's Unix socket.
  public var isRemote: Bool { !endpoint.isFileURL }

  public func start() {
    guard stopped else { return }
    stopped = false
    retry = Self.minimumRetry
    connect()
  }

  public func stop() {
    stopped = true
    cancelReconnect?()
    cancelReconnect = nil
    detach("Connection closed.")
    state = .idle
  }

  public func archiveDetail(_ request: ArchiveDetailRequest) async throws -> ArchiveDetail {
    let result = try await retryArchiveRead { try await self.request("archive.detail", request.params) }
    return try decodeReporting(ArchiveDetail.self, from: result, source: .server)
  }

  public func archivedLogs(_ request: ArchivedLogsRequest) async throws -> [LogRecord] {
    struct Result: Decodable { var records: [LogRecord] }
    let result = try await retryArchiveRead { try await self.request("logs.query", request.params) }
    return try decodeReporting(Result.self, from: result, source: .server).records
  }

  /// Cancellation ends only this local await and ignores a late reply, keeping shared subscriptions connected.
  /// The protocol has no request cancellation: sent work continues until completion or its server limit
  /// (60 seconds for stats), and can occupy a request slot until then.
  public func request(_ method: String, _ params: [String: JSONValue]) async throws -> JSONValue {
    try Task.checkCancellation()
    guard isOpen, let transport else { throw ServerError(code: "not-connected", message: "Not connected to stim-server.") }
    return try await send(on: transport, method, params, cancellable: true)
  }

  /// Sends a read the server can refuse with `limit-exceeded` while this connection runs its maximum number of
  /// requests, and retries it with backoff. A refusal that outlasts the retries says the server is busy instead.
  public func read(_ method: String, _ params: [String: JSONValue]) async throws -> JSONValue {
    for delay in busyRetryDelays {
      do {
        return try await request(method, params)
      } catch let error as ServerError where error.code == "limit-exceeded" {
        try await Task.sleep(for: delay)
      }
    }
    do {
      return try await request(method, params)
    } catch let error as ServerError where error.code == "limit-exceeded" {
      throw ServerError(
        code: error.code,
        message:
          "The local stim-server is still busy with earlier requests from Stim Desktop. Wait a minute and try again. If this keeps happening, quit and reopen Stim Desktop."
      )
    }
  }

  @MainActor private final class ReportRead {
    var task: Task<Void, Never>?
    var waiters: [Int: CheckedContinuation<JSONValue, Error>] = [:]
  }

  /// Reads a fresh Desktop report snapshot for `target`. A read of the same target already in flight on this connection
  /// is joined instead of sent again; otherwise the target is invalidated first, only that target when the server
  /// supports it. With `restart`, a new read is sent even while one is in flight, and later callers join it instead.
  /// A cancelled caller stops waiting at once, and a read whose callers have all cancelled is not sent further.
  public func report(_ target: [String: JSONValue], restart: Bool = false) async throws -> JSONValue {
    try Task.checkCancellation()
    let key = String(decoding: try Self.sortedEncoder.encode(JSONValue.object(target)), as: UTF8.self)
    let shared: ReportRead
    if !restart, let running = reportReads[key] {
      shared = running
    } else {
      var scope: [String: JSONValue] = [:]
      if case .open(let hello) = state, hello.desktopApi == ServerProtocol.desktopApi {
        scope = target
      }
      let read = ReportRead()
      reportReads[key] = read
      read.task = Task { @MainActor [weak self, scope] in
        let result: Result<JSONValue, Error>
        if let self {
          result = await Result.awaiting {
            _ = try await self.read("desktop.reports.invalidate", scope)
            return try await self.read("desktop.reports.get", target)
          }
          if self.reportReads[key] === read { self.reportReads[key] = nil }
        } else {
          result = .failure(CancellationError())
        }
        let waiters = read.waiters.values
        read.waiters = [:]
        for waiter in waiters { waiter.resume(with: result) }
      }
      shared = read
    }
    nextReportWaiter += 1
    let waiter = nextReportWaiter
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        shared.waiters[waiter] = continuation
      }
    } onCancel: {
      Task { @MainActor [weak self] in self?.stopWaiting(waiter, on: shared, key: key) }
    }
  }

  private func stopWaiting(_ waiter: Int, on read: ReportRead, key: String) {
    guard let continuation = read.waiters.removeValue(forKey: waiter) else { return }
    continuation.resume(throwing: CancellationError())
    guard read.waiters.isEmpty else { return }
    read.task?.cancel()
    if reportReads[key] === read { reportReads[key] = nil }
  }

  private static let sortedEncoder: JSONEncoder = {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    return encoder
  }()

  /// `onSubscribed` runs each time the server accepts the subscription, before the events it then sends; `params`
  /// is read at each of those times, so a resubscription can carry newer values.
  public func subscribe(
    _ method: String, params: @escaping @MainActor () -> [String: JSONValue],
    onSubscribed: @escaping @MainActor ([String: JSONValue]) -> Void,
    onEvent: @escaping @MainActor (ServerEvent) -> Void,
    onVideo: @escaping @MainActor (VideoPacket) -> Void
  ) -> () -> Void {
    let sub = Subscription(
      method: method, params: params, onSubscribed: onSubscribed, onEvent: onEvent, onVideo: onVideo)
    let key = ObjectIdentifier(sub)
    subscriptions[key] = sub
    if isOpen, let transport { sendSubscribe(sub, on: transport) }
    return { [weak self] in
      guard let self, let sub = self.subscriptions.removeValue(forKey: key) else { return }
      sub.cancelRetry?()
      if let id = sub.serverID { self.unsubscribe(id) }
    }
  }

  private func unsubscribe(_ id: String) {
    guard let transport else { return }
    Task {
      guard transport === self.transport, isOpen else { return }
      _ = try? await send(on: transport, "unsubscribe", ["subscription": .string(id)])
    }
  }

  /// Starts one action stream without replay. Cancellation waits for acceptance and the unsubscribe reply.
  /// Events received during cancellation go only to onCancellationEvent until the reply arrives.
  public func subscribeAction(
    _ method: String, params: [String: JSONValue],
    onCancellationEvent: @escaping @MainActor (ServerEvent) -> Void = { _ in },
    onEvent: @escaping @MainActor (ServerEvent) -> Void
  ) throws -> () async throws -> Void {
    guard isOpen, let transport else {
      throw ServerError(code: "not-connected", message: "Not connected to stim-server.")
    }
    try refuseLocalOnly(method)
    var cancelling = false
    let sub = Subscription(
      method: method, params: { params }, onSubscribed: { _ in },
      onEvent: { event in
        if cancelling { onCancellationEvent(event) } else { onEvent(event) }
      }, onVideo: { _ in })
    sub.reconnects = false
    let (acceptance, continuation) = AsyncStream<Void>.makeStream()
    sub.finishAcceptance = { continuation.finish() }
    let accepted = Task { for await _ in acceptance {} }
    let id = nextID
    nextID += 1
    let message: JSONValue = .object(["id": .number(Double(id)), "method": .string(method), "params": .object(params)])
    let text = String(decoding: try JSONEncoder().encode(message), as: UTF8.self)
    let key = ObjectIdentifier(sub)
    subscriptions[key] = sub
    actionReplies[id] = sub
    transport.send(text)
    var cancellation: Task<Void, Error>?
    return { [weak self] in
      if let cancellation { return try await cancellation.value }
      cancelling = true
      let task = Task { @MainActor [weak self] in
        defer { self?.subscriptions.removeValue(forKey: key) }
        await accepted.value
        guard let self, let id = sub.serverID, transport === self.transport, self.isOpen else { return }
        do {
          _ = try await self.send(on: transport, "unsubscribe", ["subscription": .string(id)])
        } catch let error as ServerError where error.code == "unknown-subscription" {
        }
      }
      cancellation = task
      try await task.value
    }
  }

  private func failAction(_ sub: Subscription, code: String, message: String) {
    sub.finishAcceptance?()
    sub.finishAcceptance = nil
    guard subscriptions.removeValue(forKey: ObjectIdentifier(sub)) != nil else { return }
    sub.onEvent(
      ServerEvent(
        name: "error", subscription: sub.serverID ?? "",
        fields: ["error": .object(["code": .string(code), "message": .string(message)])]))
  }

  private func connect() {
    generation += 1
    let current = generation
    state = .connecting
    if endpoint.isFileURL, !checkLocalSocket() { return }
    let onEvent: @MainActor (ServerTransportEvent) -> Void = { [weak self] event in
      self?.receive(event, generation: current)
    }
    Task {
      guard current == generation, !stopped else { return }
      let bootstrap = isRemote ? nil : self.bootstrap()
      let transport = makeTransport(endpoint, onEvent)
      self.transport = transport
      do {
        let result = try await send(
          on: transport, "hello",
          [
            "client": .object([
              "name": .string(clientName), "version": .string(clientVersion),
              "desktopApi": .number(Double(ServerProtocol.desktopApi)),
            ])
          ]
          .merging(bootstrap == nil ? [:] : ["desktopBootstrap": .bool(true)]) { $1 })
        guard current == generation else { return }
        let hello = try decodeReporting(HelloResult.self, from: result, source: .server)
        // compat C7 permanent
        guard hello.desktopApi == ServerProtocol.desktopApi else {
          let older = (hello.desktopApi ?? 0) < ServerProtocol.desktopApi
          let server = "stim \(hello.server.version) on \(hello.server.name)"
          let refusal: (String, String)
          if isRemote {
            if hello.desktopApi == nil {
              refusal = (
                "desktop-api-1x",
                "\(server) is a 1.x server. On that machine, update Stim Desktop if it runs the server, otherwise run npm i -g stim@latest, stop the old server, then run stim service install or stim serve."
              )
            } else if older {
              refusal = (
                "desktop-api-older",
                "\(server) is older than Stim Desktop. On that machine, update Stim Desktop (Stim > Check for Updates) or run stim engine update. If that says no engine is installed, run npm i -g stim@latest, then stim service install."
              )
            } else {
              refusal = (
                "desktop-api-newer",
                "\(server) uses a newer Desktop API. Update Stim Desktop (Stim > Check for Updates)."
              )
            }
          } else if older {
            refusal = (
              "protocol-unsupported", "The Stim engine \(hello.server.version) is older than Stim Desktop; run stim engine update"
            )
          } else {
            refusal = (
              "protocol-unsupported",
              "The Stim engine \(hello.server.version) uses a newer Desktop API. Update Stim Desktop (Stim > Check for Updates)."
            )
          }
          throw ServerError(code: refusal.0, message: refusal.1)
        }
        // compat end
        if let bootstrap, let challenge = hello.desktopBootstrap {
          guard let proof = bootstrap.clientProof(for: challenge) else {
            throw ServerError(code: "forbidden", message: "The server could not prove its private Desktop bootstrap.")
          }
          let result = try await send(on: transport, "desktop.authenticate", ["proof": .string(proof)])
          guard current == generation, transport === self.transport, !stopped else { return }
          guard case .object(let fields) = result, fields["authorized"] == .bool(true) else {
            throw ServerError(code: "forbidden", message: "The server did not authorize private Desktop access.")
          }
          hasDesktopAuthority = true
        } else if !isRemote, let owner = hello.host?.owner, ["service", "cli"].contains(owner),
          hello.capabilities.contains("control")
        {
          hasDesktopAuthority = true
        }
        retry = Self.minimumRetry
        state = .open(hello)
        guard current == generation, transport === self.transport, !stopped else { return }
        for sub in subscriptions.values { sendSubscribe(sub, on: transport) }
      } catch {
        guard current == generation else { return }
        detach("Connection lost.")
        transport.close()
        if let refusal = error as? ServerError, refusal.refusesClient {
          stopped = true
          state = .refused(refusal)
        } else if !stopped {
          scheduleReconnect(error.localizedDescription)
        }
      }
    }
  }

  private func checkLocalSocket() -> Bool {
    let maximumPathBytes = MemoryLayout.size(ofValue: sockaddr_un().sun_path) - 1
    guard endpoint.path.utf8.count <= maximumPathBytes else {
      stopped = true
      state = .refused(
        ServerError(
          code: "socket-path-too-long",
          message:
            "The local socket path exceeds macOS's limit of \(maximumPathBytes) bytes. Use a shorter Stim home and restart Stim Desktop."
        ))
      return false
    }
    let directory = endpoint.deletingLastPathComponent()
    if directory.path == "/tmp/stim-sockets-\(getuid())" {
      var directoryInfo = stat()
      var socketInfo = stat()
      guard lstat(directory.path, &directoryInfo) == 0,
        lstat(endpoint.path, &socketInfo) == 0,
        StimHome.isPrivateLocalSocket(directory: directoryInfo, socket: socketInfo)
      else {
        scheduleReconnect("The local socket and its directory must be private, user-owned and not symbolic links.")
        return false
      }
    }
    return true
  }

  private func receive(_ event: ServerTransportEvent, generation: Int) {
    guard generation == self.generation, transport != nil else { return }
    switch event {
    case .text(let text): receive(text)
    case .data(let data):
      guard let packet = VideoPacket(data) else { return }
      for sub in subscriptions.values where sub.serverID == packet.subscription {
        sub.retry = Self.minimumRetry
        sub.onVideo(packet)
      }
    case .closed(let reason):
      detach(reason)
      if !stopped { scheduleReconnect(reason) }
    case .refused(let refusal):
      detach(refusal.message)
      stopped = true
      state = .refused(refusal)
    }
  }

  private func malformed() {
    let reason = "stim-server sent a malformed message."
    DebugLog.warning(.server, reason)
    detach(reason)
    if !stopped { scheduleReconnect(reason) }
  }

  private func receive(_ text: String) {
    guard case .object(let message)? = try? JSONDecoder().decode(JSONValue.self, from: Data(text.utf8)) else {
      return malformed()
    }
    let id: Int?
    switch message["id"] {
    case nil, .null?, .string?: id = nil
    case .number(let number)?:
      guard let exact = ServerProtocol.exactInteger(number) else { return malformed() }
      id = exact
    default: return malformed()
    }
    if let seq = message["seq"], seq.number.flatMap(ServerProtocol.exactInteger) == nil { return malformed() }
    if let id {
      if let sub = actionReplies.removeValue(forKey: id) {
        if case .object(let fields)? = message["result"], let subscription = fields["subscription"]?.string {
          sub.serverID = subscription
          sub.finishAcceptance?()
          sub.finishAcceptance = nil
        } else {
          if case .object(let failure)? = message["error"] {
            failAction(
              sub, code: failure["code"]?.string ?? "unknown",
              message: failure["message"]?.string ?? "The server refused the action stream.")
          } else {
            failAction(sub, code: "bad-response", message: "The server did not accept the action stream.")
          }
        }
        return
      }
      guard let (continuation, sub) = pending.removeValue(forKey: id) else { return }
      if case .object(let error)? = message["error"] {
        let code = error["code"]?.string ?? "unknown"
        continuation.resume(throwing: ServerError(code: code, message: error["message"]?.string ?? code))
      } else {
        let result = message["result"] ?? .null
        if let sub, case .object(let fields) = result, let id = fields["subscription"]?.string {
          if subscriptions[ObjectIdentifier(sub)] === sub {
            sub.serverID = id
            sub.onSubscribed(fields)
          } else {
            unsubscribe(id)
          }
        }
        continuation.resume(returning: result)
      }
      return
    }
    if message["event"]?.string == "control-ended" {
      endControl(
        ControlEnded(
          session: message["session"]?.string, reason: message["reason"]?.string ?? "failed",
          message: message["message"]?.string ?? "Control ended."))
      return
    }
    guard let name = message["event"]?.string, let subscription = message["subscription"]?.string else { return }
    let event = ServerEvent(name: name, subscription: subscription, fields: message)
    for sub in subscriptions.values where sub.serverID == subscription {
      if name == "error" {
        if sub.reconnects { resubscribeLater(sub) } else { subscriptions.removeValue(forKey: ObjectIdentifier(sub)) }
      } else {
        sub.retry = Self.minimumRetry
      }
      sub.onEvent(event)
    }
  }

  private func send(
    on transport: ServerTransport, _ method: String, _ params: [String: JSONValue], cancellable: Bool = false,
    subscription: Subscription? = nil
  ) async throws
    -> JSONValue
  {
    try refuseLocalOnly(method)
    let id = nextID
    nextID += 1
    let message: JSONValue = .object(["id": .number(Double(id)), "method": .string(method), "params": .object(params)])
    let text = String(decoding: try JSONEncoder().encode(message), as: UTF8.self)
    return try await withTaskCancellationHandler {
      if cancellable { try Task.checkCancellation() }
      return try await withCheckedThrowingContinuation { continuation in
        pending[id] = (continuation, subscription)
        transport.send(text)
      }
    } onCancel: {
      guard cancellable else { return }
      Task { @MainActor [weak self] in
        self?.pending.removeValue(forKey: id)?.continuation.resume(throwing: CancellationError())
      }
    }
  }

  private func refuseLocalOnly(_ method: String) throws {
    guard isRemote, ServerProtocol.isLocalOnly(method) else { return }
    throw ServerError(code: "forbidden", message: "\(method) is only for this Mac's own stim-server.")
  }

  private func sendSubscribe(_ sub: Subscription, on transport: ServerTransport) {
    Task {
      do {
        @MainActor func subscribe() async throws {
          guard subscriptions[ObjectIdentifier(sub)] === sub, transport === self.transport else {
            throw CancellationError()
          }
          _ = try await send(on: transport, sub.method, sub.params(), subscription: sub)
        }
        if sub.params()["archive"] != nil {
          try await retryArchiveRead(subscribe)
        } else {
          try await subscribe()
        }
      } catch {
        guard subscriptions[ObjectIdentifier(sub)] === sub, transport === self.transport else { return }
        let failure = error as? ServerError ?? ServerError(code: "subscribe-failed", message: error.localizedDescription)
        sub.onEvent(
          ServerEvent(
            name: "error", subscription: "",
            fields: ["error": .object(["code": .string(failure.code), "message": .string(failure.message)])]))
      }
    }
  }

  private func resubscribeLater(_ sub: Subscription) {
    let transport = self.transport
    let delay = sub.retry
    sub.serverID = nil
    sub.retry = min(sub.retry * 2, Self.maximumRetry)
    sub.cancelRetry = schedule(delay) { [weak self] in
      guard let self, let transport, transport === self.transport, self.isOpen,
        self.subscriptions[ObjectIdentifier(sub)] === sub
      else { return }
      sub.cancelRetry = nil
      self.sendSubscribe(sub, on: transport)
    }
  }

  public func observeControlEnded(_ onEnded: @escaping @MainActor (ControlEnded) -> Void) -> () -> Void {
    let key = UUID()
    controlObservers[key] = onEnded
    return { [weak self] in self?.controlObservers[key] = nil }
  }

  private func endControl(_ ended: ControlEnded) {
    for observer in controlObservers.values { observer(ended) }
  }

  private func detach(_ reason: String) {
    hasDesktopAuthority = false
    let transport = self.transport
    self.transport = nil
    if transport != nil { endControl(ControlEnded(session: nil, reason: "failed", message: reason)) }
    generation += 1
    for sub in actionReplies.values { sub.finishAcceptance?() }
    actionReplies.removeAll()
    for sub in subscriptions.values where !sub.reconnects {
      failAction(sub, code: "connection-lost", message: reason)
    }
    for sub in subscriptions.values {
      sub.serverID = nil
      sub.cancelRetry?()
      sub.cancelRetry = nil
    }
    let failed = pending
    pending = [:]
    for (continuation, _) in failed.values {
      continuation.resume(throwing: ServerError(code: "connection-lost", message: reason))
    }
    transport?.close()
  }

  private func scheduleReconnect(_ reason: String) {
    let delay = retry
    retry = min(retry * 2, Self.maximumRetry)
    state = .waiting(retryIn: delay, reason: reason)
    cancelReconnect = schedule(delay) { [weak self] in
      guard let self, !self.stopped else { return }
      self.cancelReconnect = nil
      self.connect()
    }
  }
}

/// A WebSocket over the Unix socket stimd names in `$STIM_HOME/run/stimd.json`, reporting on the main actor. Before the
/// upgrade it declares `kind: desktop`, asks stimd to start its network listener (`net.ensure`, whose port goes to
/// `onListening`) and hands the connection to it (`net.connect`); a listener stimd cannot start refuses the connection.
/// URLSession cannot reach a Unix socket, and Network.framework's WebSocket protocol aborts on a Unix endpoint before
/// it sends the upgrade, so this frames a plain stream connection with `WebSocketFraming`.
@MainActor public final class UnixSocketTransport: ServerTransport {
  private let socket: WebSocketStream

  /// Keyframes of a full-size device screen are several megabytes.
  nonisolated static let maximumMessageSize = 16 * 1024 * 1024

  /// `socket` is the socket's file URL.
  public static func make(_ socket: URL, _ onEvent: @escaping @MainActor (ServerTransportEvent) -> Void)
    -> ServerTransport
  {
    UnixSocketTransport(path: socket.path, onListening: { _ in }, onEvent: onEvent)
  }

  /// `loopbackOnly` asks for a listener that serves this Mac only, while Allow connections is off, and `port` for a
  /// port other than the default 7787, 0 for one the system picks.
  public init(
    path: String, loopbackOnly: Bool = true, port: Int? = nil, onListening: @escaping @MainActor (Int) -> Void,
    onEvent: @escaping @MainActor (ServerTransportEvent) -> Void
  ) {
    socket = WebSocketStream(
      to: .unix(path: path), using: .tcp, host: "localhost", path: "/", maximumMessageSize: Self.maximumMessageSize,
      prelude: Self.stimdPrelude(loopbackOnly: loopbackOnly, port: port, onListening: onListening)
    ) { event in
      switch event {
      case .message(.text, let payload): onEvent(.text(String(decoding: payload, as: UTF8.self)))
      case .message(.binary, let payload): onEvent(.data(payload))
      case .message: break
      case .closed(let description, _, _): onEvent(.closed(description))
      case .refused(let text): onEvent(.refused(ServerError(code: "net-refused", message: text)))
      }
    }
  }

  public func send(_ text: String) { socket.send(.text, Data(text.utf8)) }

  public func close() { socket.close() }

  /// The lines stimd's CLI socket reads before it hands the connection to its network listener.
  static func stimdPrelude(loopbackOnly: Bool, port: Int?, onListening: @escaping @MainActor (Int) -> Void)
    -> [WebSocketStream.PreludeStep]
  {
    let encoder = JSONEncoder()
    encoder.outputFormatting = .sortedKeys
    let line = { (fields: [String: JSONValue]) in
      (try? encoder.encode(JSONValue.object(fields))).map { $0 + Data([10]) } ?? Data()
    }
    return [
      // compat C7 permanent
      .init(line: line(["kind": .string("desktop")])) { reply in
        if reply["op"] == .string("hello") { return .proceed }
        if reply["op"] == .string("engine-changed") { return .close("The Stim daemon is switching engines.") }
        let message = reply["message"]?.string ?? "stimd refused Stim Desktop."
        return reply["code"] == .string("daemon-ending") ? .close(message) : .refuse(message)
      },
      // compat end
      .init(
        line: line([
          "op": .string("net.ensure"),
          "params": .object(
            ["loopbackOnly": .bool(loopbackOnly)].merging(port.map { ["port": .number(Double($0))] } ?? [:]) { $1 }),
        ])
      ) { reply in
        if reply["op"] == .string("net"), reply["listening"] == .bool(true),
          let port = reply["port"]?.number.flatMap(ServerProtocol.exactInteger)
        {
          onListening(port)
          return .proceed
        }
        if reply["op"] == .string("engine-changed") { return .close("The Stim daemon is switching engines.") }
        let message = reply["message"]?.string ?? "stimd did not start its network listener."
        return reply["code"] == .string("daemon-ending") ? .close(message) : .refuse(message)
      },
      .init(line: line(["op": .string("net.connect")])) { reply in
        if reply["op"] == .string("net.connected") { return .proceed }
        return .close(reply["message"]?.string ?? "stimd's network listener stopped.")
      },
    ]
  }
}
