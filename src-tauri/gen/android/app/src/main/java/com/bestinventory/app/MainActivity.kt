package com.bestinventory.app

import android.content.Context
import android.net.wifi.WifiManager
import android.os.Bundle
import android.webkit.WebView

class MainActivity : TauriActivity() {
  // Без этой блокировки часть телефонов отбрасывает широковещательные пакеты Wi-Fi,
  // и устройства Best Inventory не находят друг друга.
  private var multicastLock: WifiManager.MulticastLock? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    // Без enableEdgeToEdge: верхняя строка программы не уходит под строку состояния.
    super.onCreate(savedInstanceState)
    try {
      val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
      multicastLock = wifi.createMulticastLock("best-inventory").apply {
        setReferenceCounted(false)
        acquire()
      }
    } catch (_: Exception) {
    }
  }

  // Масштаб двумя пальцами — только у просмотра фото (его делает сама программа), не у всего окна.
  override fun onWebViewCreate(webView: WebView) {
    webView.settings.setSupportZoom(false)
    webView.settings.builtInZoomControls = false
    webView.settings.displayZoomControls = false
  }

  override fun onDestroy() {
    try { multicastLock?.release() } catch (_: Exception) {}
    super.onDestroy()
  }
}
