package com.o2coexist

import android.content.Intent
import android.os.Bundle
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import java.io.IOException
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Request
import okhttp3.Response

class MainActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val app = application as CoexistApplication
        val sides = app.sides
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 96, 48, 48)
        }
        root.addView(TextView(this).apply { text = "O2 Coexist" })
        root.addView(TextView(this).apply { text = "Datadog first: ${app.datadogFirst}" })

        fun button(label: String, onClick: () -> Unit) {
            root.addView(Button(this).apply {
                text = label
                isAllCaps = false
                setOnClickListener { onClick() }
            })
        }

        button("Handled error") { sides.forEach { it.handledError() } }
        button("Custom action") { sides.forEach { it.customAction() } }
        button("Send log") { sides.forEach { it.log() } }
        button("Fetch ok") { fetch("ok") }
        button("Fetch missing") { fetch("missing") }
        button("Stop session") { sides.forEach { it.stopSession() } }
        button("Go to Details") { startActivity(Intent(this, DetailsActivity::class.java)) }
        button("Crash") { throw IllegalStateException("coexist crash") }
        setContentView(ScrollView(this).apply { addView(root) })
    }

    private fun fetch(path: String) {
        val request = Request.Builder().url("${BuildConfig.DD_INTAKE}/app/$path").build()
        (application as CoexistApplication).http.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) = Unit
            override fun onResponse(call: Call, response: Response) = response.close()
        })
    }
}
