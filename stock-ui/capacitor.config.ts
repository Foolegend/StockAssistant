import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.stockassistant.app',
  appName: 'StockAssistant',
  webDir: 'dist/stock-ui/browser',
  server: {
    // The backend is usually a LAN HTTP server (http://192.168.x.x:8015).
    // Serving the WebView from http://localhost avoids mixed-content blocking
    // and keeps localhost as a secure context for microphone access.
    androidScheme: 'http',
    cleartext: true,
  },
  android: {
    allowMixedContent: true,
  },
  plugins: {
    // MainActivity applies system-bar insets itself so the WebView is padded
    // reliably on every Android WebView version; avoid double handling here.
    SystemBars: {
      insetsHandling: 'disable',
    },
  },
};

export default config;
