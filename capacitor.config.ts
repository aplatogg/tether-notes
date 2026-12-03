import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.tethernotes.app",
  appName: "Tether Notes",
  webDir: "out",
  server: {
    androidScheme: "https",
    hostname: "app.tethernotes.local",
  },
};

export default config;
