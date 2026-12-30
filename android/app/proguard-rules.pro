# Keep JavascriptInterface methods from removal/obfuscation
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class com.zgs7157.crossdrop.NativeBridge { *; }
