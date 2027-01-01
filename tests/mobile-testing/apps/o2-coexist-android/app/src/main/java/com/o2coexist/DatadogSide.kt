package com.o2coexist

import android.app.Application
import com.datadog.android.Datadog
import com.datadog.android._InternalProxy
import com.datadog.android.core.configuration.BatchSize
import com.datadog.android.core.configuration.Configuration
import com.datadog.android.core.configuration.UploadFrequency
import com.datadog.android.log.Logger
import com.datadog.android.log.Logs
import com.datadog.android.log.LogsConfiguration
import com.datadog.android.okhttp.DatadogInterceptor
import com.datadog.android.privacy.TrackingConsent
import com.datadog.android.rum.GlobalRumMonitor
import com.datadog.android.rum.Rum
import com.datadog.android.rum.RumActionType
import com.datadog.android.rum.RumConfiguration
import com.datadog.android.rum.RumErrorSource
import com.datadog.android.rum.tracking.ActivityViewTrackingStrategy
import com.datadog.android.sessionreplay.SessionReplay
import com.datadog.android.sessionreplay.SessionReplayConfiguration
import okhttp3.Interceptor

object DatadogSide : Side {
    private const val BASE = "${BuildConfig.DD_INTAKE}/dd"
    private lateinit var logger: Logger

    override fun start(app: Application) {
        val configuration = Configuration.Builder("local-only", BuildConfig.OO_ENV, "", "coexist-datadog")
            .setUploadFrequency(UploadFrequency.FREQUENT)
            .setBatchSize(BatchSize.SMALL)
            .also { if (BASE.startsWith("http://")) _InternalProxy.allowClearTextHttp(it) }
            .build()
        Datadog.initialize(app, configuration, TrackingConsent.GRANTED)
        Rum.enable(
            RumConfiguration.Builder("coexist-datadog")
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

    override fun interceptor(): Interceptor = DatadogInterceptor.Builder(listOf("10.0.2.2")).build()

    override fun handledError() = GlobalRumMonitor.get()
        .addError("coexist handled error", RumErrorSource.SOURCE, RuntimeException("coexist handled error"))

    override fun customAction() = GlobalRumMonitor.get().addAction(RumActionType.CUSTOM, "coexist custom action")

    override fun log() = logger.i("coexist log")

    override fun stopSession() = GlobalRumMonitor.get().stopSession()
}
