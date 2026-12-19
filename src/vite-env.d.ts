/// <reference types="vite/client" />

declare const __APP_VERSION__: string;
declare const __BUILD_DATE__: string;

interface Window {
  __XUYU_READY__?: boolean;
}