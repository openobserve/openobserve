import Foundation
import DatadogCore
import DatadogLogs
import DatadogRUM
import DatadogSessionReplay

/// Imports one SDK only: both declare `RUM`, `Logs` and `Logger`, so one file cannot use both unqualified.
enum DatadogSide {
    private static var logger: LoggerProtocol?

    static func start() {
        Datadog.initialize(
            with: Datadog.Configuration(
                clientToken: "local-only",
                env: GeneratedConfig.env,
                service: "coexist-datadog",
                batchSize: .small,
                uploadFrequency: .frequent
            ),
            trackingConsent: .granted
        )
        RUM.enable(with: rumConfiguration)
        Logs.enable(with: Logs.Configuration(customEndpoint: URL(string: "\(GeneratedConfig.datadogIntake)/dd/logs")))
        SessionReplay.enable(
            with: SessionReplay.Configuration(
                replaySampleRate: 100,
                textAndInputPrivacyLevel: .maskAll,
                imagePrivacyLevel: .maskAll,
                touchPrivacyLevel: .show,
                customEndpoint: URL(string: "\(GeneratedConfig.datadogIntake)/dd/replay")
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
            applicationID: "coexist-datadog",
            sessionSampleRate: 100,
            uiKitViewsPredicate: DefaultUIKitRUMViewsPredicate(),
            uiKitActionsPredicate: DefaultUIKitRUMActionsPredicate(),
            urlSessionTracking: .init(),
            customEndpoint: URL(string: "\(GeneratedConfig.datadogIntake)/dd/rum")
        )
        configuration.telemetrySampleRate = 0
        // Documented in the SDK README: Datadog records the other SDK's uploads unless they are dropped here.
        configuration.resourceEventMapper = { $0.resource.url.hasPrefix(GeneratedConfig.host) ? nil : $0 }
        return configuration
    }
}
