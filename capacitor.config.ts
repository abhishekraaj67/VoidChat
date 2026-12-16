import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.voidchat.messenger',
  appName: 'VoidChat',
  webDir: 'dist',
  server: {
    androidScheme: 'https',
  },
};

export default config;
