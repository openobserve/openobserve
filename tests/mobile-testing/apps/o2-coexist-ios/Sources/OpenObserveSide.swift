import Foundation
import OpenObserveCore
import OpenObserveLogs
import OpenObserveRUM
import OpenObserveSessionReplay
import OpenObserveCrashReporting

/// Imports one SDK only: both declare `RUM`, `Logs` and `Logger`, so one file cannot use both unqualified.
enum OpenObserveSide {
    private static var logger: LoggerProtocol?

    static func start() {
        OpenObserve.initialize(
            with: OpenObserve.Configuration(
                clientToken: GeneratedConfig.token,
                env: GeneratedConfig.env,
                service: "coexist-openobserve",
                batchSize: .small,
                uploadFrequency: .frequent
            ),
            trackingConsent: .granted
        )
        CrashReporting.enable()
        RUM.enable(with: rumConfiguration)
        Logs.enable(with: Logs.Configuration(customEndpoint: URL(string: "\(GeneratedConfig.host)/rum/v1/\(GeneratedConfig.org)/logs")))
        SessionReplay.enable(
            with: SessionReplay.Configuration(
                replaySampleRate: 100,
                textAndInputPrivacyLevel: .maskAll,
                imagePrivacyLevel: .maskAll,
                touchPrivacyLevel: .show,
                customEndpoint: URL(string: "\(GeneratedConfig.host)/rum/v1/\(GeneratedConfig.org)/replay")
            )
        )
        logger = Logger.create(with: Logger.Configuration(name: "coexist"))
    }

    static func handledError() {
        RUMMonitor.shared().addError(message: "coexist handled error", source: .source)
    }

    static func customAction() {
        RUMMonitor.shared().addAction(type: .custom, name: "coexist custom action")
    }

    static func log() {
        logger?.info("coexist log")
    }

    static func stopSession() {
        RUMMonitor.shared().stopSession()
    }

    private static var rumConfiguration: RUM.Configuration {
        var configuration = RUM.Configuration(
            applicationID: "coexist-openobserve",
            sessionSampleRate: 100,
            uiKitViewsPredicate: DefaultUIKitRUMViewsPredicate(),
            uiKitActionsPredicate: DefaultUIKitRUMActionsPredicate(),
            urlSessionTracking: .init(),
            customEndpoint: URL(string: "\(GeneratedConfig.host)/rum/v1/\(GeneratedConfig.org)/rum")
        )
        configuration.telemetrySampleRate = 0
        return configuration
    }
}
