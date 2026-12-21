package com.webphone.companion

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.provider.Settings
import android.media.projection.MediaProjectionManager
import android.graphics.Color
import android.os.Bundle
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.view.Gravity
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import android.util.Base64
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.security.KeyStore
import java.util.concurrent.Executors
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.spec.GCMParameterSpec

class MainActivity : Activity() {
    private val bg = Color.rgb(9,14,25)
    private val cyan = Color.rgb(64,220,235)
    private val muted = Color.rgb(155,171,190)
    private val executor = Executors.newSingleThreadExecutor()
    private lateinit var api: EditText
    private lateinit var code: EditText
    private lateinit var device: EditText
    private lateinit var status: TextView
    private lateinit var fileAccessStatus: TextView
    private val projectionRequest = 4102
    private val folderRequest = 4103

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = bg
        window.navigationBarColor = bg
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(26,42,26,28)
            setBackgroundColor(bg)
        }
        root.addView(label("WEBPHONE",13,cyan,true))
        root.addView(space(18))
        root.addView(label("Your phone.\nYour browser.\nYour control.",29,Color.WHITE,true))
        root.addView(space(12))
        root.addView(label("Enter the one-time code displayed by WebPhone on your laptop. No second approval is required.",14,muted))
        root.addView(space(24))
        val card = LinearLayout(this).apply {
            orientation=LinearLayout.VERTICAL
            setPadding(18,18,18,18)
            setBackgroundColor(Color.rgb(18,27,43))
        }
        card.addView(label("DEVICE CONNECTION",12,cyan,true))
        card.addView(space(8))
        status=label("Not paired",19,Color.WHITE,true)
        card.addView(status)
        card.addView(space(14))
        api=input("Pairing Worker URL (https://...)")
        api.setText(getPreferences(0).getString("api",""))
        card.addView(api)
        card.addView(space(10))
        code=input("8-digit pairing code")
        code.inputType=2
        card.addView(code)
        card.addView(space(10))
        device=input("Device name")
        device.setText(android.os.Build.MODEL)
        card.addView(device)
        card.addView(space(14))
        val pair=Button(this).apply {
            text="PAIR THIS PHONE"; isAllCaps=false
            setTextColor(Color.rgb(5,18,27)); setBackgroundColor(cyan)
            setOnClickListener { pairDevice() }
        }
        card.addView(pair,LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,ViewGroup.LayoutParams.WRAP_CONTENT))
        val screen = Button(this).apply {
            text="START SCREEN SHARING"; isAllCaps=false
            setOnClickListener {
                val manager=getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
                startActivityForResult(manager.createScreenCaptureIntent(),projectionRequest)
            }
        }
        card.addView(screen,LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,ViewGroup.LayoutParams.WRAP_CONTENT))
        val remote = Button(this).apply {
            text="CONFIGURE REMOTE CONTROL"; isAllCaps=false
            setOnClickListener { startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)) }
        }
        card.addView(remote,LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,ViewGroup.LayoutParams.WRAP_CONTENT))
        val notifications = Button(this).apply {
            text = "ENABLE NOTIFICATION MIRRORING"; isAllCaps = false
            setOnClickListener { startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)) }
        }
        card.addView(notifications,LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,ViewGroup.LayoutParams.WRAP_CONTENT))
        val usageAccess = Button(this).apply {
            text = "CONFIGURE APP USAGE ACCESS"; isAllCaps = false
            setOnClickListener { startActivity(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS)) }
        }
        card.addView(usageAccess,LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,ViewGroup.LayoutParams.WRAP_CONTENT))
        card.addView(space(16))
        card.addView(label("FILE ACCESS",12,cyan,true))
        fileAccessStatus = label("No shared folder selected",13,muted)
        card.addView(fileAccessStatus)
        val chooseFolder = Button(this).apply {
            text = "CHOOSE A FOLDER TO SHARE"; isAllCaps = false
            setOnClickListener {
                val picker = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
                }
                startActivityForResult(picker, folderRequest)
            }
        }
        card.addView(chooseFolder,LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,ViewGroup.LayoutParams.WRAP_CONTENT))
        val removeFolder = Button(this).apply {
            text = "REMOVE FOLDER ACCESS"; isAllCaps = false
            setOnClickListener { clearSharedFolder() }
        }
        card.addView(removeFolder,LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,ViewGroup.LayoutParams.WRAP_CONTENT))
        root.addView(card,LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,ViewGroup.LayoutParams.WRAP_CONTENT))
        root.addView(space(18))
        val reconnect=Button(this).apply {
            text="RESTORE TRUSTED CONNECTION"; isAllCaps=false
            setOnClickListener { reconnect() }
        }
        root.addView(reconnect,LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,ViewGroup.LayoutParams.WRAP_CONTENT))
        root.addView(space(16))
        root.addView(label("Unused pairing codes expire after four hours. Once paired, trust remains until you disconnect or the laptop revokes this device. Phone features request their own Android permissions.",12,muted))
        setContentView(root)
        refreshFileAccessStatus()
        if (getPreferences(0).contains("token")) reconnect()
    }

    @Deprecated("Deprecated Android activity result API; retained for compatibility")
    override fun onActivityResult(requestCode:Int,resultCode:Int,data:Intent?) {
        super.onActivityResult(requestCode,resultCode,data)
        if (requestCode == folderRequest) {
            if (resultCode == RESULT_OK && data?.data != null) {
                val uri = data.data!!
                val flags = data.flags and (Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
                try {
                    contentResolver.takePersistableUriPermission(uri, flags)
                    getPreferences(0).edit().putString("sharedFolderUri", uri.toString()).apply()
                    refreshFileAccessStatus()
                    toast("Folder access granted. You can remove it at any time.")
                } catch (e: Exception) {
                    toast("Could not retain folder access: " + (e.message ?: "permission unavailable"))
                }
            }
            return
        }
        if(requestCode==projectionRequest) {
            if(resultCode==RESULT_OK && data!=null) {
                val prefs=getPreferences(0)
                val apiUrl=prefs.getString("api","") ?: ""
                val pairId=prefs.getString("pairId","") ?: ""
                val encrypted=prefs.getString("token","") ?: ""
                if(apiUrl.isBlank() || pairId.isBlank() || encrypted.isBlank()) {
                    toast("Pair this phone and restore its trusted connection first.")
                    return
                }
                val intent=Intent(this,ScreenCaptureService::class.java)
                    .putExtra(ScreenCaptureService.EXTRA_RESULT_CODE,resultCode)
                    .putExtra(ScreenCaptureService.EXTRA_RESULT_DATA,data)
                    .putExtra(ScreenCaptureService.EXTRA_API,apiUrl)
                    .putExtra(ScreenCaptureService.EXTRA_PAIR_ID,pairId)
                    .putExtra(ScreenCaptureService.EXTRA_TOKEN,decrypt(encrypted))
                if(android.os.Build.VERSION.SDK_INT>=26) startForegroundService(intent) else startService(intent)
                toast("Screen capture approved. Open Screen mirror on your laptop first.")
            } else toast("Screen sharing was not started.")
        }
    }

    private fun clearSharedFolder() {
        val prefs = getPreferences(0)
        val value = prefs.getString("sharedFolderUri", null)
        if (value.isNullOrBlank()) { toast("No shared folder is selected."); return }
        try {
            contentResolver.releasePersistableUriPermission(android.net.Uri.parse(value), Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        } catch (_: Exception) { }
        prefs.edit().remove("sharedFolderUri").apply()
        refreshFileAccessStatus()
        toast("Folder access removed.")
    }

    private fun refreshFileAccessStatus() {
        if (!::fileAccessStatus.isInitialized) return
        val value = getPreferences(0).getString("sharedFolderUri", null)
        val granted = contentResolver.persistedUriPermissions.any { it.uri.toString() == value && it.isReadPermission }
        fileAccessStatus.text = if (granted) "A folder is shared with WebPhone" else "No shared folder selected"
    }

    private fun pairDevice() {
        val base=api.text.toString().trim().trimEnd('/')
        val pin=code.text.toString().trim()
        if (!base.startsWith("https://") || !pin.matches(Regex("\\d{8}"))) {
            toast("Enter a valid HTTPS Worker URL and 8-digit code.")
            return
        }
        val name=device.text.toString().trim().ifEmpty { android.os.Build.MODEL }
        status.text="Pairing…"
        executor.execute {
            try {
                val result=post("$base/api/pair/claim",JSONObject().put("code",pin).put("deviceName",name))
                val token=result.getString("deviceToken")
                val pairId=result.optString("pairId")
                if (pairId.isBlank()) throw Exception("Pairing response missing pair ID. Check the deployed Worker version.")
                getPreferences(0).edit().putString("api",base).putString("pairId",pairId)
                    .putString("deviceName",name).putString("token",encrypt(token)).apply()
                runOnUiThread { status.text="Paired with $name"; toast("WebPhone device paired.") }
            } catch (e:Exception) {
                runOnUiThread { status.text="Not paired"; toast(e.message ?: "Pairing failed.") }
            }
        }
    }

    private fun reconnect() {
        val p=getPreferences(0)
        val base=p.getString("api","") ?: ""
        val pairId=p.getString("pairId","") ?: ""
        val encrypted=p.getString("token","") ?: ""
        if(base.isBlank()||pairId.isBlank()||encrypted.isBlank()) { toast("No saved trusted device. Pair with a new code."); return }
        status.text="Restoring connection…"
        executor.execute {
            try {
                val result=post("$base/api/device/connect",JSONObject().put("pairId",pairId).put("deviceToken",decrypt(encrypted)))
                runOnUiThread { status.text="Trusted · "+result.optString("deviceName","Android"); toast("Trusted connection restored.") }
            } catch(e:Exception) {
                runOnUiThread { status.text="Connection unavailable"; toast(e.message ?: "Reconnect failed. It may have been revoked.") }
            }
        }
    }

    private fun post(url:String,data:JSONObject):JSONObject {
        val c=URL(url).openConnection() as HttpURLConnection
        c.requestMethod="POST"; c.connectTimeout=12000; c.readTimeout=12000; c.doOutput=true
        c.setRequestProperty("Content-Type","application/json")
        c.outputStream.use { it.write(data.toString().toByteArray(Charsets.UTF_8)) }
        val stream=if(c.responseCode in 200..299)c.inputStream else c.errorStream
        val result=stream.bufferedReader().use { it.readText() }
        c.disconnect()
        val obj=JSONObject(result)
        if(obj.has("error")) throw Exception(obj.getString("error").replace('_',' '))
        return obj
    }

    private fun encrypt(value:String):String {
        val cipher=Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE,secretKey())
        return Base64.encodeToString(cipher.iv+cipher.doFinal(value.toByteArray()),Base64.NO_WRAP)
    }
    private fun decrypt(value:String):String {
        val raw=Base64.decode(value,Base64.NO_WRAP)
        val cipher=Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE,secretKey(),GCMParameterSpec(128,raw.copyOfRange(0,12)))
        return String(cipher.doFinal(raw.copyOfRange(12,raw.size)))
    }
    private fun secretKey():javax.crypto.SecretKey {
        val store=KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey("webphone_device_key",null) as? javax.crypto.SecretKey)?.let { return it }
        val gen=KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES,"AndroidKeyStore")
        gen.init(KeyGenParameterSpec.Builder("webphone_device_key",KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setRandomizedEncryptionRequired(true).build())
        return gen.generateKey()
    }
    private fun input(hintText:String)=EditText(this).apply {
        hint=hintText; setHintTextColor(muted); setTextColor(Color.WHITE); textSize=14f
        setPadding(14,12,14,12); setBackgroundColor(Color.rgb(28,40,59))
    }
    private fun label(text:String,size:Int,color:Int,bold:Boolean=false)=TextView(this).apply {
        this.text=text; textSize=size.toFloat(); setTextColor(color)
        if(bold) setTypeface(null,1)
    }
    private fun space(h:Int)=TextView(this).apply { layoutParams=LinearLayout.LayoutParams(1,h) }
    private fun toast(message:String)=Toast.makeText(this,message,Toast.LENGTH_LONG).show()
    override fun onDestroy(){ executor.shutdown(); super.onDestroy() }
}
