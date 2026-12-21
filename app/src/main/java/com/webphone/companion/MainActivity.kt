package com.webphone.companion

import android.app.Activity
import android.graphics.Color
import android.graphics.Typeface
import android.os.Bundle
import android.view.Gravity
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView

class MainActivity : Activity() {
    private val background = Color.rgb(9, 14, 25)
    private val panel = Color.rgb(18, 27, 43)
    private val cyan = Color.rgb(64, 220, 235)
    private val muted = Color.rgb(155, 171, 190)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = background
        window.navigationBarColor = background

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(28, 48, 28, 32)
            setBackgroundColor(background)
        }

        root.addView(label("WEBPHONE", 13, cyan, true))
        root.addView(space(18))
        root.addView(label("Your phone.\nYour browser.\nYour control.", 30, Color.WHITE, true))
        root.addView(space(14))
        root.addView(label(
            "Connect this Android device to your WebPhone dashboard with a secure pairing session.",
            15, muted
        ))
        root.addView(space(30))

        val statusCard = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(20, 20, 20, 20)
            setBackgroundColor(panel)
        }
        statusCard.addView(label("DEVICE STATUS", 12, cyan, true))
        statusCard.addView(space(10))
        statusCard.addView(label("Not paired", 21, Color.WHITE, true))
        statusCard.addView(space(6))
        statusCard.addView(label("This app is the companion endpoint. No access is enabled until you pair and grant each permission.", 13, muted))
        root.addView(statusCard, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ))
        root.addView(space(26))

        root.addView(label("FIRST CONNECTION", 12, cyan, true))
        root.addView(space(10))
        root.addView(label("1. Open WebPhone in your browser.\n2. Choose Add Android device.\n3. Scan the one-time QR code shown there.", 14, Color.WHITE))
        root.addView(space(22))

        val pairButton = Button(this).apply {
            text = "PAIR DEVICE"
            isAllCaps = false
            setTextColor(Color.rgb(5, 18, 27))
            setBackgroundColor(cyan)
            setOnClickListener {
                showMessage("Pairing will be enabled after the secure backend is connected.")
            }
        }
        root.addView(pairButton, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ))

        root.addView(space(18))
        root.addView(label(
            "Privacy first: screen sharing, notifications, files and remote actions will each require explicit Android permission. You can disconnect at any time.",
            12, muted
        ))
        setContentView(root)
    }

    private fun label(text: String, size: Int, color: Int, bold: Boolean = false) =
        TextView(this).apply {
            this.text = text
            textSize = size.toFloat()
            setTextColor(color)
            typeface = if (bold) Typeface.DEFAULT_BOLD else Typeface.DEFAULT
            gravity = Gravity.START
        }

    private fun space(height: Int) = TextView(this).apply {
        layoutParams = LinearLayout.LayoutParams(1, height)
    }

    private fun showMessage(message: String) {
        android.widget.Toast.makeText(this, message, android.widget.Toast.LENGTH_LONG).show()
    }
}
