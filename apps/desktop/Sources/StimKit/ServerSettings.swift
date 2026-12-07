import Foundation

/// A settings mutation's typed outcome and exact masked server payload.
public struct ServerSettingWrite: Sendable {
  public let result: SettingsWriteResult
  public let payload: JSONValue
}

/// Sends one write through the proved same-home Desktop connection. Cancellation ends the local await;
/// sent work remains bounded by the server and is never automatically retried.
@MainActor public func writeServerSetting(
  _ key: String, value: String?, scope: SettingScope, cwd: String,
  stimHome: String, diagnostics: Diagnostics = .shared, connection: (client: ServerClient, home: String)?
) async throws -> ServerSettingWrite {
  try Task.checkCancellation()
  let client = try desktopActionServer(connection, stimHome: stimHome, action: "change settings for this Stim home")
  guard case .open(let hello) = client.state, hello.desktopApi == ServerProtocol.desktopApi else {
    throw ServerError(code: "unsupported", message: "Update stim-server to change settings from Desktop.")
  }
  var params: [String: JSONValue] = [
    "cwd": .string(cwd), "key": .string(key), "scope": .string(scope.rawValue),
    "action": .string(value == nil ? "unset" : "set"),
  ]
  if let value { params["value"] = .string(value) }
  let payload = try await client.request("desktop.settings.write", params)
  try Task.checkCancellation()
  let result: SettingsWriteResult
  if case .object(let fields) = payload, fields["code"] != nil {
    result = .refused(try decodeReporting(SettingsRefusal.self, from: payload, source: .server, diagnostics: diagnostics))
  } else {
    result = .written(
      try decodeReporting(SettingsWritePayload.self, from: payload, source: .server, diagnostics: diagnostics).setting)
  }
  return ServerSettingWrite(result: result, payload: payload)
}

/// Reads masked settings for a selected folder from the matching local server, without a CLI fallback.
@MainActor public func readServerSettings(
  stimHome: String, diagnostics: Diagnostics = .shared, connection: (client: ServerClient, home: String)?, cwd: String
) async throws -> SettingsPayload {
  try Task.checkCancellation()
  guard let client = readCapableServer(connection, stimHome: stimHome) else {
    throw ServerError(code: "not-connected", message: "The local stim-server is not ready to read settings for this Stim home.")
  }
  guard case .open(let hello) = client.state, hello.desktopApi == ServerProtocol.desktopApi else {
    throw ServerError(code: "unsupported", message: "Update the local stim-server to read settings for selected folders.")
  }
  let result = try await client.read("desktop.settings.get", ["cwd": .string(cwd)])
  return try decodeReporting(SettingsPayload.self, from: result, source: .server, diagnostics: diagnostics)
}

/// Reads the settings fields defined by the matching local server, without consulting an external CLI installation.
@MainActor public func readServerSettingsSchema(
  stimHome: String, connection: (client: ServerClient, home: String)?
) async throws -> [SettingField] {
  try Task.checkCancellation()
  guard let client = readCapableServer(connection, stimHome: stimHome) else {
    throw ServerError(
      code: "not-connected", message: "The local stim-server is not ready to describe settings for this Stim home.")
  }
  guard case .open(let hello) = client.state, hello.desktopApi == ServerProtocol.desktopApi else {
    throw ServerError(code: "unsupported", message: "Update the local stim-server to describe settings from Desktop.")
  }
  let schema = try await client.request("desktop.settings.schema", [:])
  try Task.checkCancellation()
  return try SettingsSchema.fields(from: JSONEncoder().encode(schema))
}

/// A paired machine's settings: the fields its own schema defines, so they match its Stim version, and its values.
public struct PairedSettings: Sendable {
  public let fields: [SettingField]
  public let payload: SettingsPayload
}

/// Reads a paired machine's settings over its connection. A machine whose Stim predates `settings.schema` throws
/// `outdated`, which says to update Stim there.
@MainActor public func readPairedSettings(_ client: ServerClient, machine: String) async throws -> PairedSettings {
  do {
    let schema = try await client.read("settings.schema", [:])
    let payload = try await client.read("settings.get", [:])
    try Task.checkCancellation()
    return PairedSettings(
      fields: try SettingsSchema.fields(from: JSONEncoder().encode(schema)),
      payload: try decodeReporting(SettingsPayload.self, from: payload, source: .server))
  } catch let error as ServerError where error.code == "unknown-method" {
    throw pairedSettingsOutdated(machine)
  }
}

/// Writes one machine-layer setting on a paired machine with `settings.write`, or removes it for a nil value. The
/// machine refuses a gate, sensitive or non-machine setting, and a pairing without control.
@MainActor public func writePairedSetting(
  _ client: ServerClient, machine: String, key: String, value: String?
) async throws -> SettingsWriteResult {
  var params: [String: JSONValue] = ["key": .string(key), "action": .string(value == nil ? "unset" : "set")]
  if let value { params["value"] = .string(value) }
  let payload: JSONValue
  do {
    payload = try await client.request("settings.write", params)
  } catch let error as ServerError where error.code == "unknown-method" {
    throw pairedSettingsOutdated(machine)
  }
  if case .object(let fields) = payload, fields["code"] != nil {
    return .refused(try decodeReporting(SettingsRefusal.self, from: payload, source: .server))
  }
  return .written(try decodeReporting(SettingsWritePayload.self, from: payload, source: .server).setting)
}

func pairedSettingsOutdated(_ machine: String) -> ServerError {
  ServerError(
    code: "outdated",
    message: "\(machine) runs a Stim that does not take settings from another machine. Update Stim on \(machine) first.")
}
