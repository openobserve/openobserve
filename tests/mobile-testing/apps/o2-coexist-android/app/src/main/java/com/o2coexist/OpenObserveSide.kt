package com.o2coexist

import android.app.Application
import com.openobserve.android.OpenObserve
import com.openobserve.android._InternalProxy
import com.openobserve.android.core.configuration.BatchSize
import com.openobserve.android.core.configuration.Configuration
import com.openobserve.android.core.configuration.UploadFrequency
import com.openobserve.android.log.Logger
import com.openobserve.android.log.Logs
import com.openobserve.android.log.LogsConfiguration
import com.openobserve.android.okhttp.OpenObserveInterceptor
import com.openobserve.android.privacy.TrackingConsent
import com.openobserve.android.rum.GlobalRumMonitor
import com.openobserve.android.rum.Rum
import com.openobserve.android.rum.RumActionType
import com.openobserve.android.rum.RumConfiguration
import com.openobserve.android.rum.RumErrorSource
import com.openobserve.android.rum.tracking.ActivityViewTrackingStrategy
import com.openobserve.android.sessionreplay.SessionReplay
import com.openobserve.android.sessionreplay.SessionReplayConfiguration
import okhttp3.Interceptor

object OpenObserveSide : Side {
    private const val BASE = "${BuildConfig.OO_HOST}/rum/v1/${BuildConfig.OO_ORG}"
    private lateinit var logger: Logger

    override fun start(app: Application) {
        val configuration = Configuration.Builder(BuildConfig.OO_TOKEN, BuildConfig.OO_ENV, "", "coexist-openobserve")
            .setUploadFrequency(UploadFrequency.FREQUENT)
            .setBatchSize(BatchSize.SMALL)
            .also { if (BASE.startsWith("http://")) _InternalProxy.allowClearTextHttp(it) }
            .build()
        OpenObserve.initialize(app, configuration, TrackingConsent.GRANTED)
        Rum.enable(
            RumConfiguration.Builder("coexist-openobserve")
                .useCustomEndpoint("$BASE/rum")
                .trackUserInteractions()
                .setTelemetrySampleRate(0f)
                .useViewTrackingStrategy(ActivityViewTrackingStrategy(false))
                .build(),
        )
        Logs.enable(LogsConfiguration.Builder().useCustomEndpoint("$BASE/logs").build())
        SessionReplay.enable(SessionReplayConfiguration.Builder(100f).useCustomEndpoint("$BASE/replay").build())
        logger = Logger.Builder().setName("coexist").build()
    }

    override fun interceptor(): Interceptor = OpenObserveInterceptor.Builder(listOf("10.0.2.2")).build()

    override fun handledError() = GlobalRumMonitor.get()
        .addError("coexist handled error", RumErrorSource.SOURCE, RuntimeException("coexist handled error"))

    override fun customAction() = GlobalRumMonitor.get().addAction(RumActionType.CUSTOM, "coexist custom action")

    override fun log() = logger.i("coexist log")

    override fun stopSession() = GlobalRumMonitor.get().stopSession()
}
