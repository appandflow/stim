import SwiftUI

enum PageInset {
  static let horizontal: CGFloat = Space.xxl
  static let menuGlyphOverhang: CGFloat = Space.xs
}

enum CardMetrics {
  static let headerPadding: CGFloat = Space.xl
}

struct PageHeading: View {
  var title: String
  var detail: String? = nil

  var body: some View {
    VStack(alignment: .leading, spacing: Space.xs) {
      Text(title)
        .font(.stim(.title, weight: .bold))
        .foregroundStyle(Palette.text)
        .accessibilityAddTraits(.isHeader)
      if let detail {
        Text(detail).font(.stim(.callout)).foregroundStyle(Palette.secondary).monospacedDigit()
      }
    }
  }
}
