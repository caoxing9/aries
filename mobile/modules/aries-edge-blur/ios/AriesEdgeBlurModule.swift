import ExpoModulesCore

/// The blur at a screen's edge that a conversation scrolls out under, behind its floating bars.
public final class AriesEdgeBlurModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AriesEdgeBlur")

    View(AriesEdgeBlurView.self) {
      Prop("edge") { (view, edge: String?) in
        view.edge = edge == "bottom" ? .bottom : .top
      }
    }
  }
}
