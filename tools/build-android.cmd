@echo off
rem Сборка Best Inventory для Android: подписанный APK для телефонов и планшетов на arm64.
rem Ключ подписи — общий с HTML Note: M:\Android\keys\keystore.properties (в git не попадает).
chcp 65001 >nul
cd /d "%~dp0.."
if not defined CARGO_HOME set "CARGO_HOME=M:\Rust\cargo"
if not defined RUSTUP_HOME set "RUSTUP_HOME=M:\Rust\rustup"
if not defined JAVA_HOME set "JAVA_HOME=M:\Android\jdk-17"
if not defined ANDROID_HOME set "ANDROID_HOME=M:\Android\sdk"
if not defined NDK_HOME set "NDK_HOME=M:\Android\sdk\ndk\27.2.12479018"
if not defined GRADLE_USER_HOME set "GRADLE_USER_HOME=M:\Android\gradle"
rem Компоновщик Android NDK на Windows не понимает русские буквы в пути,
rem поэтому промежуточные файлы Rust для Android собираются в папке с латинским путём.
set "CARGO_TARGET_DIR=M:\Android\bi-target"
set "PATH=%CARGO_HOME%\bin;%JAVA_HOME%\bin;%PATH%"
if not exist "src-tauri\gen\android\keystore.properties" if exist "M:\Android\keys\keystore.properties" copy /y "M:\Android\keys\keystore.properties" "src-tauri\gen\android\keystore.properties" >nul
call npm install --no-fund --no-audit || goto :fail
call npx tauri android build --apk --target aarch64 || goto :fail
echo.
echo Готово. APK:
dir /s /b "src-tauri\gen\android\app\build\outputs\apk\*release*.apk"
if "%1"=="" pause
exit /b 0
:fail
echo.
echo Сборка не удалась, смотрите сообщения выше.
if "%1"=="" pause
exit /b 1
