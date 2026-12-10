import StimKit
import SwiftUI

/// Active and recent `stim test` runs for a workspace, used both on the main canvas for device-less workspaces
/// and as a compact section in the inspector.
struct TestRunsSection: View {
  var runs: [TestRun]
  var prominent = false
  #if DEBUG
    @Environment(\.fixtureDate) private var fixtureDate
  #else
    private var fixtureDate: Date? { nil }
  #endif

  private var hasRunning: Bool { runs.contains(where: \.isRunning) }

  var body: some View {
    TimelineView(.periodic(from: .now, by: hasRunning ? 1 : 30)) { context in
      let now = fixtureDate ?? context.date
      VStack(alignment: .leading, spacing: Space.md) {
        HStack(spacing: Space.sm) {
          SectionLabel(title: "Tests")
          if hasRunning {
            let activeCount = runs.filter(\.isRunning).count
            Pill(activeCount == 1 ? "Running" : "\(activeCount) running", tone: .brand, size: .small)
          }
          Spacer(minLength: 0)
        }
        Card(radius: prominent ? Radius.card : Radius.control, border: prominent ? Palette.border : nil, clipsContent: false) {
          VStack(spacing: 0) {
            ForEach(Array(runs.enumerated()), id: \.element.id) { index, run in
              if index > 0 {
                Rectangle().fill(Palette.separator).frame(height: 1)
              }
              TestRunRow(
                run: run, now: now, prominent: prominent,
                initiallyExpanded: prominent && index == 0 && run.trimmedErrorTail != nil
              )
            }
          }
        }
      }
    }
  }
}

private struct TestRunRow: View {
  var run: TestRun
  var now: Date
  var prominent: Bool
  @State private var expanded: Bool

  init(run: TestRun, now: Date, prominent: Bool, initiallyExpanded: Bool) {
    self.run = run
    self.now = now
    self.prominent = prominent
    _expanded = State(initialValue: initiallyExpanded)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: Space.sm) {
      HStack(alignment: .firstTextBaseline, spacing: Space.sm) {
        statusIndicator
        Text(run.title)
          .font(.stim(prominent ? .body : .callout, weight: .semibold))
          .foregroundStyle(Palette.text)
          .lineLimit(1)
        statusBadge
        Spacer(minLength: Space.sm)
        if let duration = run.durationLabel(at: now) {
          Text(duration)
            .font(.stim(.footnote))
            .monospacedDigit()
            .foregroundStyle(run.isRunning ? Palette.primary : Palette.secondary)
            .fixedSize()
        }
      }
      if let command = run.trimmedCommand {
        Text(verbatim: command)
          .font(.stim(.caption, mono: true))
          .foregroundStyle(Palette.secondary)
          .lineLimit(prominent ? 2 : 1)
          .truncationMode(.middle)
          .textSelection(.enabled)
      }
      HStack(spacing: Space.xs) {
        if run.placement == .remote {
          Image(systemName: "desktopcomputer")
            .iconFont(IconSize.micro)
            .foregroundStyle(Palette.secondary)
            .accessibilityHidden(true)
        }
        Text(run.placementLabel)
          .foregroundStyle(run.placement == .remote ? Palette.secondary : Palette.tertiary)
        if let age = run.ageLabel(at: now) {
          Text("\u{00B7} \(age)")
            .foregroundStyle(Palette.tertiary)
        }
      }
      .font(.stim(.caption))
      if let errorTail = run.trimmedErrorTail {
        AnimatedDisclosure(isExpanded: expanded) {
          Button {
            expanded.toggle()
          } label: {
            HStack(spacing: Space.xs) {
              Image(systemName: "chevron.right")
                .iconFont(IconSize.micro, weight: .semibold)
                .foregroundStyle(Palette.error)
                .rotationEffect(.degrees(expanded ? 90 : 0))
                .frame(width: 10)
              Text(expanded ? "Hide failure output" : "Show failure output")
                .font(.stim(.caption, weight: .medium))
                .foregroundStyle(Palette.error)
              Spacer(minLength: 0)
            }
            .padding(.vertical, Space.xxs)
            .contentShape(Rectangle())
          }
          .buttonStyle(.hoverRow(outset: Space.xs))
          .accessibilityValue(expanded ? "Expanded" : "Collapsed")
        } content: {
          errorTailBox(errorTail)
        }
      }
    }
    .padding(.horizontal, prominent ? Space.xl : Space.lg)
    .padding(.vertical, prominent ? Space.lg : Space.md)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(run.isRunning ? Palette.primary.opacity(0.05) : .clear)
    .accessibilityElement(children: .contain)
    .accessibilityLabel(run.accessibilitySummary(at: now))
  }

  @ViewBuilder private var statusIndicator: some View {
    switch run.status {
    case .running:
      ProgressView()
        .controlSize(.mini)
        .frame(width: 12, height: 12)
        .accessibilityHidden(true)
    case .passed:
      Image(systemName: "checkmark.circle.fill")
        .iconFont(IconSize.compact)
        .foregroundStyle(Palette.success)
        .accessibilityHidden(true)
    case .failed:
      Image(systemName: "xmark.circle.fill")
        .iconFont(IconSize.compact)
        .foregroundStyle(Palette.error)
        .accessibilityHidden(true)
    case .cancelled:
      Image(systemName: "minus.circle.fill")
        .iconFont(IconSize.compact)
        .foregroundStyle(Palette.warning)
        .accessibilityHidden(true)
    case .other:
      StatusDot(color: Palette.tertiary, size: 7)
    }
  }

  @ViewBuilder private var statusBadge: some View {
    let text = run.exitCodeLabel.map { "\(run.statusLabel) (\($0))" } ?? run.statusLabel
    Text(text)
      .font(.stim(.caption, weight: run.status == .failed || run.isRunning ? .semibold : .medium))
      .foregroundStyle(Color(run.tone))
      .lineLimit(1)
      .fixedSize()
  }

  private func errorTailBox(_ tail: String) -> some View {
    ScrollView(.horizontal, showsIndicators: true) {
      Text(verbatim: tail)
        .font(.stim(.caption, mono: true))
        .foregroundStyle(Palette.error)
        .textSelection(.enabled)
        .fixedSize(horizontal: true, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
    .padding(Space.md)
    .background(RoundedRectangle(cornerRadius: Radius.chip).fill(Palette.background))
    .overlay(RoundedRectangle(cornerRadius: Radius.chip).strokeBorder(Palette.error.opacity(0.3)))
  }
}
