package com.o2coexist

import android.app.Application
import okhttp3.Interceptor

/** One implementation per SDK, kept identical so every event count can be compared one to one. */
interface Side {
    fun start(app: Application)
    fun interceptor(): Interceptor
    fun handledError()
    fun customAction()
    fun log()
    fun stopSession()
}
