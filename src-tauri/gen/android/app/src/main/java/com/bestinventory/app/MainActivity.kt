package com.bestinventory.app

import android.content.Context
import android.graphics.Color
import android.net.wifi.WifiManager
import android.os.Bundle
import android.view.ViewGroup
import android.webkit.WebView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  // Без этой блокировки часть телефонов отбрасывает широковещательные пакеты Wi-Fi,
  // и устройства Best Inventory не находят друг друга.
  private var multicastLock: WifiManager.MulticastLock? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    // Под строкой состояния и кнопками — цвет фона программы, а не белые полосы.
    window.decorView.setBackgroundColor(Color.parseColor("#18191C"))
    try {
      val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
      multicastLock = wifi.createMulticastLock("best-inventory").apply {
        setReferenceCounted(false)
        acquire()
      }
    } catch (_: Exception) {
    }
  }

  override fun onWebViewCreate(webView: WebView) {
    // Масштаб двумя пальцами — только у просмотра фото (его делает сама программа), не у всего окна.
    webView.settings.setSupportZoom(false)
    webView.settings.builtInZoomControls = false
    webView.settings.displayZoomControls = false

    // С Android 15 окно всегда рисуется «от края до края», и на Android 16 это не отключить:
    // строка состояния, кнопки навигации, вырез камеры и клавиатура ложатся поверх страницы.
    // Отодвигаем WebView от них полями, тогда страница целиком в видимой части экрана.
    ViewCompat.setOnApplyWindowInsetsListener(webView) { v, insets ->
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      (v.layoutParams as? ViewGroup.MarginLayoutParams)?.let { lp ->
        val bottom = maxOf(bars.bottom, ime.bottom)
        if (lp.leftMargin != bars.left || lp.topMargin != bars.top || lp.rightMargin != bars.right || lp.bottomMargin != bottom) {
          lp.setMargins(bars.left, bars.top, bars.right, bottom)
          v.layoutParams = lp
        }
      }
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(webView)
  }

  override fun onDestroy() {
    try { multicastLock?.release() } catch (_: Exception) {}
    super.onDestroy()
  }
}
