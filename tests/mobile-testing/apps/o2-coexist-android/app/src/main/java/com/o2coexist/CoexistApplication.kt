package com.o2coexist

import android.app.Application
import android.provider.Settings
import okhttp3.OkHttpClient

class CoexistApplication : Application() {
    val sides = listOf(OpenObserveSide, DatadogSide)

    val http: OkHttpClient by lazy {
        OkHttpClient.Builder().apply { sides.forEach { addInterceptor(it.interceptor()) } }.build()
    }

    var datadogFirst = false
        private set

    override fun onCreate() {
        super.onCreate()
        // Both SDKs start before any activity exists, so the order cannot come from an intent extra.
        datadogFirst = Settings.Global.getInt(contentResolver, "coexist_datadog_first", 0) == 1
        (if (datadogFirst) sides.reversed() else sides).forEach { it.start(this) }
    }
}
