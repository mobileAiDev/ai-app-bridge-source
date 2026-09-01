-keep class io.github.mobileaidev.aiappbridge.android.AiAppBridgeInitProvider {
    public <init>();
}

-keep class io.github.mobileaidev.aiappbridge.android.AiAppBridge {
    public static final io.github.mobileaidev.aiappbridge.android.AiAppBridge INSTANCE;
    public static final void start(android.content.Context);
    public static final void startObservation(android.content.Context);
    public static final void configureObservation(android.content.Context, boolean, boolean);
    public static final void stopObservation();
    public static final void updateFlutterSnapshot(java.lang.String);
    public static final void setFlutterActionHandler(io.github.mobileaidev.aiappbridge.android.AiAppBridge$FlutterActionHandler);
    public static final void recordLog(java.lang.String, java.lang.String, java.lang.String, java.lang.String);
    public static final void recordNetwork(java.lang.String, java.lang.String, int, long, java.lang.String, java.lang.String, java.lang.String);
    public static final void recordNetworkAuto(java.lang.String, java.lang.String, java.lang.String, int, long, java.lang.String, java.lang.String, java.lang.String, java.lang.String, java.lang.String);
    public static final void recordState(java.lang.String, java.lang.String, java.lang.String);
    public static final void recordEvent(java.lang.String, java.lang.String, java.lang.String);
}

-keep interface io.github.mobileaidev.aiappbridge.android.AiAppBridge$FlutterActionHandler {
    public java.lang.String handle(java.lang.String);
}
