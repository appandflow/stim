import Foundation

/// Reads an ios/android doctor report from the matching local server, without a CLI fallback. With `fresh` the server
/// reads again; without it the server answers with a report under a minute old or joins a read under way.
@MainActor public func readPlatformDoctor(
  stimHome: String, diagnostics: Diagnostics = .shared, connection: (client: ServerClient, home: String)?, cwd: String,
  platform: String, fresh: Bool
) async throws -> DoctorReport {
  try Task.checkCancellation()
  guard let client = readCapableServer(connection, stimHome: stimHome) else {
    throw ServerError(code: "not-connected", message: "The local stim-server is not ready to check tools for this Stim home.")
  }
  guard case .open(let hello) = client.state,
    hello.desktopApi == ServerProtocol.desktopApi
  else {
    throw ServerError(code: "unsupported", message: "Update the local stim-server to check platform tools.")
  }
  let target: [String: JSONValue] = ["report": .string("doctor"), "cwd": .string(cwd), "platform": .string(platform)]
  let result = try await fresh ? client.report(target) : client.read("desktop.reports.get", target)
  guard case .object(let snapshot) = result, snapshot["pending"] == .bool(false), let value = snapshot["value"] else {
    throw ServerError(code: "bad-response", message: "The local stim-server did not return a completed tool report.")
  }
  return try decodeReporting(DoctorReport.self, from: value, source: .server, diagnostics: diagnostics)
}
