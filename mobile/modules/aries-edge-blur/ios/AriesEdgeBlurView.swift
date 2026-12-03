import ExpoModulesCore
import UIKit

/// A blur, full at its edge and gone at its other side: a gradient masks it.
/// UIKit's own soft scroll edge (iOS 26) comes only under its own bars and to
/// a scroll view the right way up; a conversation's list is upside down and
/// its bars are drawn by React Native, so this stands in for it, the same on
/// every iOS. Touches pass through it.
final class AriesEdgeBlurView: ExpoView {
  enum Edge { case top, bottom }

  var edge: Edge = .top {
    didSet { if edge != oldValue { setNeedsLayout() } }
  }

  private let blur = UIVisualEffectView(effect: UIBlurEffect(style: .regular))
  private let fade = CAGradientLayer()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    isUserInteractionEnabled = false
    blur.isUserInteractionEnabled = false
    addSubview(blur)
    // Eased: most of the blur near the edge, a long tail to nothing.
    fade.colors = [1, 0.85, 0.5, 0.15, 0].map { UIColor(white: 0, alpha: $0).cgColor }
    fade.locations = [0, 0.3, 0.6, 0.85, 1]
    blur.layer.mask = fade
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    blur.frame = bounds
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    fade.frame = blur.bounds
    fade.startPoint = CGPoint(x: 0.5, y: edge == .top ? 0 : 1)
    fade.endPoint = CGPoint(x: 0.5, y: edge == .top ? 1 : 0)
    CATransaction.commit()
  }

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    nil
  }
}
