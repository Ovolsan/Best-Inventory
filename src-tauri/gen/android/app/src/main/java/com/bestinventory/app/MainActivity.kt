package com.bestinventory.app

import android.content.Context
import android.graphics.Color
import android.net.wifi.WifiManager
import android.os.Bundle
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

class MainActivity : TauriActivity() {
  // Без этой блокировки часть телефонов отбрасывает широковещательные пакеты Wi-Fi,
  // и устройства Best Inventory не находят друг друга.
  private var multicastLock: WifiManager.MulticastLock? = null

  // Строка состояния скрыта (настройка «Скрывать строку состояния»): часы и значки — свайпом сверху.
  @Volatile private var statusHidden = false
  private var webViewRef: WebView? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    // Под строкой состояния и кнопками — цвет фона программы, а не белые полосы.
    val bg = Color.parseColor("#18191C")
    window.decorView.setBackgroundColor(bg)
    // До Android 15 панели красятся сами по теме (сиреневая сверху, белая снизу) — делаем их тёмными,
    // а значки на них светлыми. На Android 15+ эти цвета не действуют: там виден фон окна выше.
    @Suppress("DEPRECATION")
    run {
      window.statusBarColor = bg
      window.navigationBarColor = bg
    }
    WindowCompat.getInsetsController(window, window.decorView).apply {
      isAppearanceLightStatusBars = false
      isAppearanceLightNavigationBars = false
    }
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
    webViewRef = webView
    // Масштаб двумя пальцами — только у просмотра фото (его делает сама программа), не у всего окна.
    webView.settings.setSupportZoom(false)
    webView.settings.builtInZoomControls = false
    webView.settings.displayZoomControls = false

    // С Android 15 окно всегда рисуется «от края до края», и на Android 16 это не отключить:
    // строка состояния, кнопки навигации, вырез камеры и клавиатура ложатся поверх страницы.
    // Отодвигаем WebView от них полями, тогда страница целиком в видимой части экрана.
    // Когда строка состояния скрыта, сверху отступа нет: страница занимает и место выреза камеры.
    ViewCompat.setOnApplyWindowInsetsListener(webView) { v, insets ->
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      val top = if (statusHidden) 0 else bars.top
      (v.layoutParams as? ViewGroup.MarginLayoutParams)?.let { lp ->
        val bottom = maxOf(bars.bottom, ime.bottom)
        if (lp.leftMargin != bars.left || lp.topMargin != top || lp.rightMargin != bars.right || lp.bottomMargin != bottom) {
          lp.setMargins(bars.left, top, bars.right, bottom)
          v.layoutParams = lp
        }
      }
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(webView)

    // «Назад»: сначала спрашиваем программу (закрыть окно, карточку, вернуться к прошлому месту).
    // Встроенный обработчик смотрит только историю страницы, а программа в неё почти не пишет —
    // поэтому раньше «Назад» часто сразу закрывал программу. Если назад некуда — сворачиваемся.
    onBackPressedDispatcher.addCallback(this, object : androidx.activity.OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        webView.evaluateJavascript("(function(){try{return !!(window.biBack&&window.biBack());}catch(e){return false;}})()") { handled ->
          if (handled != "true") moveTaskToBack(true)
        }
      }
    })

    // Мост для настройки в интерфейсе: window.BiAndroid.setStatusBarHidden(true/false).
    webView.addJavascriptInterface(object {
      @JavascriptInterface
      fun setStatusBarHidden(hidden: Boolean) {
        runOnUiThread { applyStatusBar(hidden) }
      }
    }, "BiAndroid")
  }

  private fun applyStatusBar(hidden: Boolean) {
    statusHidden = hidden
    val c = WindowCompat.getInsetsController(window, window.decorView)
    if (hidden) {
      c.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
      c.hide(WindowInsetsCompat.Type.statusBars())
    } else {
      c.show(WindowInsetsCompat.Type.statusBars())
    }
    webViewRef?.let { ViewCompat.requestApplyInsets(it) }
  }

  // После возврата из другой программы система может снова показать строку — прячем заново.
  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (hasFocus && statusHidden) applyStatusBar(true)
  }

  override fun onDestroy() {
    try { multicastLock?.release() } catch (_: Exception) {}
    super.onDestroy()
  }
}
