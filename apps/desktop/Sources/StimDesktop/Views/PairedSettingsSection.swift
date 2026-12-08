import StimKit
import SwiftUI

/// A paired machine's machine settings that another machine may change, described by that machine's own schema and
/// written with `settings.write`, which needs control access.
struct PairedSettingsSection: View {
  @ObservedObject var session: ServerSession
  var name: String
  @StateObject private var model = PairedSettingsModel()
  @State private var confirmingOff: (field: SettingField, value: JSONValue?)?

  private var access: PairedAccess? { session.pairedAccess }

  var body: some View {
    VStack(alignment: .leading, spacing: Space.md) {
      SectionLabel(title: "\(name)'s settings")
      if let error = model.error {
        Text(verbatim: error).font(.stim(.footnote)).foregroundStyle(Palette.secondary)
          .fixedSize(horizontal: false, vertical: true)
        if model.outdated { CopyableCommand(command: "stim engine update", runsOn: name) }
      } else if let settings = model.settings {
        if access?.canControl == false, let reason = access?.reason {
          Text(verbatim: reason).font(.stim(.footnote)).foregroundStyle(Palette.secondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        Card {
          VStack(alignment: .leading, spacing: 0) {
            let fields = settings.fields.filter(\.remotelyWritable)
            ForEach(fields) { field in
              if field.key != fields.first?.key { Divider() }
              row(field, entry: settings.payload.entry(field.key))
            }
          }
        }
      } else {
        ProgressView().controlSize(.small)
      }
    }
    .task(id: session.isOpen) {
      guard let client = session.client, session.isOpen else { return }
      await model.load(client, machine: name)
    }
    .confirmationDialog(
      "Stop Recording Device Screens on \(name)?",
      isPresented: Binding(get: { confirmingOff != nil }, set: { if !$0 { confirmingOff = nil } }),
      titleVisibility: .visible, presenting: confirmingOff
    ) { pending in
      Button("Turn Off and Delete Recordings", role: .destructive) { send(pending.field, pending.value) }
    } message: { _ in
      Text("Turning recording.enabled off on \(name) deletes the recordings of every workspace it turns off there.")
    }
  }

  private func row(_ field: SettingField, entry: SettingEntry?) -> some View {
    let value = entry?.layer(.machine)
    return VStack(alignment: .leading, spacing: Space.sm) {
      HStack(alignment: .firstTextBaseline, spacing: Space.md) {
        Text(field.key).font(.stim(.callout, mono: true)).foregroundStyle(Palette.text)
        Spacer()
        if model.writing.contains(field.key) { ProgressView().controlSize(.small) }
        if value != nil, access?.canControl == true {
          Button("Reset") { write(field, nil) }
            .buttonStyle(.stim())
            .disabled(model.writing.contains(field.key))
            .help("stim settings unset \(field.key) --remote \(name)")
        }
      }
      if !field.description.isEmpty {
        Text(field.description).font(.stim(.callout)).foregroundStyle(Palette.secondary)
      }
      SettingEditor(
        field: field, value: value, effective: entry?.value == .null ? nil : entry?.value, choosesLocalPaths: false
      ) { write(field, $0) }
      .disabled(access?.canControl != true || model.writing.contains(field.key))
      if let origin = entry?.originLabel {
        Text(verbatim: "Effective: \(entry?.value.display ?? "") from \(origin)")
          .font(.stim(.caption)).foregroundStyle(Palette.tertiary).lineLimit(1).truncationMode(.middle)
      }
      if let refusal = model.refusals[field.key] {
        Text(verbatim: refusal).font(.stim(.footnote)).foregroundStyle(Palette.error).textSelection(.enabled)
      }
    }
    .padding(Space.lg)
  }

  private func write(_ field: SettingField, _ value: JSONValue?) {
    if field.key == "recording.enabled", (value ?? field.defaultValue) == .bool(false) {
      confirmingOff = (field, value)
      return
    }
    send(field, value)
  }

  private func send(_ field: SettingField, _ value: JSONValue?) {
    guard let client = session.client else { return }
    model.write(field, value: value, client: client, machine: name)
  }
}

/// The settings a paired machine described and holds, refreshed after each write.
@MainActor final class PairedSettingsModel: ObservableObject {
  @Published private(set) var settings: PairedSettings?
  @Published private(set) var error: String?
  @Published private(set) var outdated = false
  @Published private(set) var writing: Set<String> = []
  @Published private(set) var refusals: [String: String] = [:]

  func load(_ client: ServerClient, machine: String) async {
    do {
      settings = try await readPairedSettings(client, machine: machine)
      error = nil
      outdated = false
    } catch is CancellationError {
    } catch {
      settings = nil
      outdated = (error as? ServerError)?.code == "outdated"
      self.error = outdated ? error.localizedDescription : "Could not load settings: \(error.localizedDescription)"
    }
  }

  func write(_ field: SettingField, value: JSONValue?, client: ServerClient, machine: String) {
    guard !writing.contains(field.key) else { return }
    writing.insert(field.key)
    refusals[field.key] = nil
    Task {
      do {
        let result = try await writePairedSetting(
          client, machine: machine, key: field.key, value: value.map(field.argument(for:)))
        if case .refused(let refusal) = result {
          refusals[field.key] = [refusal.message, refusal.remedy].compactMap { $0 }.joined(separator: " ")
        }
      } catch {
        refusals[field.key] = error.localizedDescription
      }
      await load(client, machine: machine)
      writing.remove(field.key)
    }
  }
}
