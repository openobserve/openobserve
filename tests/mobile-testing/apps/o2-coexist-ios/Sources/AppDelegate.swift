import UIKit

@main
class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        let datadogFirst = UserDefaults.standard.bool(forKey: "datadogFirst")
        if datadogFirst {
            DatadogSide.start()
            OpenObserveSide.start()
        } else {
            OpenObserveSide.start()
            DatadogSide.start()
        }

        window = UIWindow(frame: UIScreen.main.bounds)
        window?.rootViewController = UINavigationController(rootViewController: HomeViewController(datadogFirst: datadogFirst))
        window?.makeKeyAndVisible()
        return true
    }
}
