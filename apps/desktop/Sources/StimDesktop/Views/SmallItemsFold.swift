import StimKit
import SwiftUI

/// One row that stands for the rows under `CleanupRule.significantBytes`, such as "12 housekeeping items", and
/// lists them below itself when expanded.
struct SmallItemsFold<Content: View>: View {
  var title: String
  var bytes: Int64
  @Binding var expanded: Bool
  /// Leaves room for the row menu column of the worktree table.
  var menuColumn = false
  var indent: CGFloat = 0
  @ViewBuilder var content: Content

  var body: some View {
    Button {
      expanded.toggle()
    } label: {
      HStack(spacing: Space.lg) {
        Image(systemName: "chevron.right")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(Palette.tertiary)
          .rotationEffect(.degrees(expanded ? 90 : 0))
          .frame(width: 12)
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: Space.xxs) {
          Text(title).foregroundStyle(Palette.secondary)
          Text("Each under \(Format.fileSize(CleanupRule.significantBytes))")
            .font(.stim(.footnote)).foregroundStyle(Palette.tertiary)
        }
        Spacer()
        Text(Format.fileSize(bytes)).font(.stim(.footnote, mono: true)).foregroundStyle(Palette.secondary)
        if menuColumn { Color.clear.frame(width: 28) }
      }
      .padding(.leading, indent)
      .padding(.horizontal, Space.xl)
      .padding(.vertical, Space.md)
      .contentShape(Rectangle())
    }
    .buttonStyle(.hoverRow(radius: 0))
    .accessibilityValue(expanded ? "Expanded" : "Collapsed")
    if expanded { content }
  }
}
