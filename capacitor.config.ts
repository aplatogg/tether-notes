import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.tethernotes.app",
  appName: "Tether Notes",
  webDir: "out",
  server: {
    androidScheme: "https",
    hostname: "app.tethernotes.local",
  },
  android: {
    webContentsDebuggingEnabled: false,
  },
  plugins: {
    SystemBars: {
      insetsHandling: "css",
    },
  },
};

export default config;
