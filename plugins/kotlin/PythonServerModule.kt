package com.sizacode.sserver

import android.Manifest
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.Settings
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import com.chaquo.python.Python
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

class PythonServerModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName() = "PythonServerModule"

    @ReactMethod
    fun checkStoragePermission(promise: Promise) {
        val granted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Environment.isExternalStorageManager()
        } else {
            ContextCompat.checkSelfPermission(
                reactContext, Manifest.permission.READ_EXTERNAL_STORAGE
            ) == android.content.pm.PackageManager.PERMISSION_GRANTED
        }
        promise.resolve(granted)
    }

    @ReactMethod
    fun requestStoragePermission(promise: Promise) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val intent = Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION)
                intent.data = Uri.parse("package:${reactContext.packageName}")
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                reactContext.startActivity(intent)
            } else {
                val activity = reactContext.currentActivity
                if (activity != null) {
                    ActivityCompat.requestPermissions(
                        activity,
                        arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE),
                        1001
                    )
                }
            }
            promise.resolve(true)
        } catch (e: Exception) {
            promise.reject("E_PERM", e)
        }
    }

    @ReactMethod
    fun startServer(port: Int, rootPath: String, promise: Promise) {
        try {
            val py = Python.getInstance()
            val runner = py.getModule("s_server_runner")
            val code = runner.callAttr("start", port, rootPath).toString()
            promise.resolve(code)
        } catch (e: Exception) {
            promise.reject("E_START_FAILED", e)
        }
    }

    @ReactMethod
    fun stopServer(promise: Promise) {
        try {
            val py = Python.getInstance()
            val runner = py.getModule("s_server_runner")
            runner.callAttr("stop")
            promise.resolve(true)
        } catch (e: Exception) {
            promise.reject("E_STOP_FAILED", e)
        }
    }

    @ReactMethod
    fun getLocalIp(promise: Promise) {
        try {
            val py = Python.getInstance()
            val runner = py.getModule("s_server_runner")
            val ip = runner.callAttr("get_ip")?.toString()
            promise.resolve(ip)
        } catch (e: Exception) {
            // Resolve with null instead of rejecting — JS falls back to placeholder.
            promise.resolve(null)
        }
    }
}