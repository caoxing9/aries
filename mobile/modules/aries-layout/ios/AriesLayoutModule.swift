import ExpoModulesCore

/// The window's shape, for the layout: see `AriesLayoutMetricsView`.
public final class AriesLayoutModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AriesLayout")

    View(AriesLayoutMetricsView.self) {
      Events("onMetricsChange")
    }
  }
}
